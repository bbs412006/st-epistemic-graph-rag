/**
 * v1.0 遇人按需世界书档案对齐 + 双轨后台静默建图辅助模块
 * 设计原则：
 * 1. 绝不预拉世界书全量人物，仅在角色登场、资料变化或用户手动触发刷新时，定向检索该角色的世界书条目；
 * 2. 结合登场楼层的实时语境提取当前阶段的静态固有属性骨架（非事件记忆），自动过滤 MVU/COT/状态栏机制条目；
 * 3. 后台静默建图复用同一套知情边界契约，输出可直接交给图谱引擎落库的标准增量对象。
 */
import { personSection, profileOwner, isProfileHeading, staticProfileFields, plainProfileField } from './profile_fields.js';
import { characterRules } from './character_contract.js';
import { isGenericTitleAlias } from './graph_primitives.js';
import { DEFAULT_LORE_PROFILE_RULES, interpolatePromptTemplate } from './prompt_registry.js';
import { formatNumberedProse } from './sentence_anchor.js';
import { inferRelationPolarity, normalizeRelationPolarity } from './relation_history.js';
import { cleanAddressForm, isAddressLikeAliasTerm, normalizeSelfTitle } from './relation_evidence.js';

function normalizeLoreSelfTitle(raw) {
    if (typeof raw !== 'string') return '';
    const primary = raw.replace(/[（(][^）)]{1,40}[）)]\s*$/u, '').trim();
    return normalizeSelfTitle(primary, { maxLen: 16 });
}

const MECHANISM_ZH_TITLE_RE = /(?:思维链|状态栏|变量(?:表|规则|初始化)?|大总结|阶段摘要|事件｜|未决定事项|抽签池|立绘(?:展示|触发)?|插图规则|前端美化|正则规则|格式规范|输出格式|系统指令|行动选项|合理性审查)/;
const MECHANISM_EN_TITLE_RE = /(?:^|[\s·_\/\-【\[])(?:cot|mvu|initvar|system|prompt|rule|format|schema|script|style|css|html|ui|summary)(?:$|[\s·_\/\-】\]])/i;
const MECHANISM_BODY_RE = /(?:\[initvar\]|<UpdateVariable\b|<JSONPatch\b|<script\b|<style\b|<ta_hub\b|<Chain_of_Thought\b|<Storyboard_Blueprint\b|<thinking\b|<!DOCTYPE\s+html|\bgetvar\s*\(|\bsetvar\s*\()/i;

function fnv1aHex(text) {
    let h = 2166136261;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

function normalizeEntryList(book) {
    if (!book) return [];
    const raw = book.entries;
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object') return Object.values(raw);
    return [];
}

function getEntryKeys(entry) {
    const out = [];
    const pushArr = (arr) => {
        if (typeof arr === 'string') arr=arr.split(/[,，]/u);
        if (!Array.isArray(arr)) return;
        for (const item of arr) {
            if (typeof item === 'string' && item.trim()) out.push(item.trim());
        }
    };
    pushArr(entry?.key);
    pushArr(entry?.keys);
    pushArr(entry?.keysecondary);
    pushArr(entry?.secondary_keys);
    return out;
}

export function resolveLorePlaceholders(text, { userName = '', charName = '' } = {}) {
    let out = String(text ?? '');
    if (!out) return '';
    const user = String(userName || '').trim();
    const char = String(charName || '').trim();
    if (user) out = out.replace(/\{\{\s*user\s*\}\}|<USER>/gi, () => user);
    if (char) out = out.replace(/\{\{\s*char\s*\}\}|<(?:CHAR|BOT)>/gi, () => char);
    return out;
}

export function isMechanismLoreEntry(entry) {
    if (!entry || typeof entry !== 'object') return true;
    if (entry.disable === true || entry.enabled === false) return true;
    if (entry.extra?.ta_big_summary_v1) return true;
    const comment = String(entry.comment || entry.name || '').trim();
    const content = String(entry.content || '').trim();
    if (!content || (content.length < 8 && !Object.keys(staticProfileFields(content)).length)) return true;
    if (comment && (MECHANISM_ZH_TITLE_RE.test(comment) || MECHANISM_EN_TITLE_RE.test(comment))) return true;
    if (MECHANISM_BODY_RE.test(content)) return true;
    const tagDensity = (content.match(/<\/?[a-zA-Z][^>]*>/g) || []).length;
    if (tagDensity >= 12 && content.replace(/<[^>]+>/g, '').trim().length < content.length * 0.35) {
        return true;
    }
    return false;
}

/**
 * 仅收集当前角色卡附带的设定世界书条目（严格排除聊天动态大总结书）。
 */
export async function collectCharacterLoreEntries(ctx, { excludeBooks = [], watchLore } = {}) {
    if (!ctx || typeof ctx !== 'object') return [];
    const excluded = new Set(
        (Array.isArray(excludeBooks) ? excludeBooks : [])
            .map(b => String(b || '').trim())
            .filter(Boolean)
    );
    const metaSummaryBook = String(ctx.chatMetadata?.ta_big_summary_v1?.book || '').trim();
    if (metaSummaryBook) excluded.add(metaSummaryBook);

    const chid = ctx.characterId;
    const charObj = chid != null ? ctx.characters?.[chid] : null;
    const embeddedBook = charObj?.data?.character_book;
    // ST keeps additional character links in world-info.js, not necessarily
    // on getContext(). Older WebViews can still use their context loader.
    let host;
    if (typeof window!=='undefined' && window.SillyTavern &&
        ((!ctx.world_info?.charLore && !ctx.extensionSettings?.world_info?.charLore && charObj?.avatar) ||
         typeof ctx.loadWorldInfo!=='function')) {
        try { host=await import('../../../world-info.js'); } catch { /* optional host module */ }
    }

    const bookNames = new Set();
    const addBook = (name) => {
        const bn = String(name || '').trim();
        if (bn && !excluded.has(bn)) bookNames.add(bn);
    };
    const primary=String(charObj?.data?.extensions?.world || charObj?.extensions?.world || '').trim();
    addBook(primary);
    if (!primary && !normalizeEntryList(embeddedBook).length) addBook(embeddedBook?.name);

    const charAvatar = String(charObj?.avatar || '').trim();
    const charLoreList = ctx.world_info?.charLore || ctx.extensionSettings?.world_info?.charLore || host?.world_info?.charLore || [];
    if (charAvatar && Array.isArray(charLoreList)) {
        for (const item of charLoreList) {
            if (!item || (item.name !== charAvatar && item.name !== charAvatar.replace(/\.[^.]+$/u,''))) continue;
            for (const extraName of (Array.isArray(item.extraBooks) ? item.extraBooks : [])) addBook(extraName);
        }
    }
    addBook(ctx.chatMetadata?.world_info);
    const globalBooks = ctx.world_info?.selected_world_info
        || ctx.extensionSettings?.world_info?.selected_world_info
        || (Array.isArray(globalThis.selected_world_info) ? globalThis.selected_world_info : []);
    if (Array.isArray(globalBooks)) {
        for (const name of globalBooks) addBook(name);
    }

    const collected = [];
    // A successful read with zero entries is distinct from a missing book.
    Object.defineProperty(collected,'bookRead',{value:false,writable:true});
    const seenSig = new Set();
    const pushEntries = (sourceBook, rawEntries) => {
        for (const entry of rawEntries) {
            if (isMechanismLoreEntry(entry)) continue;
            const content = String(entry.content || '').trim();
            const comment = String(entry.comment || entry.name || '').trim();
            const keys = getEntryKeys(entry);
            const sig = `${comment}|${fnv1aHex(content)}`;
            if (seenSig.has(sig)) continue;
            seenSig.add(sig);
            collected.push({
                book: sourceBook,
                uid: entry.uid ?? entry.id ?? sig,
                comment,
                keys,
                constant: Boolean(entry.constant),
                content
            });
        }
    };

    const loadBook=typeof ctx.loadWorldInfo==='function' ? ctx.loadWorldInfo.bind(ctx) : host?.loadWorldInfo;
    if (typeof loadBook === 'function') {
        for (const name of bookNames) {
            try {
                const book = await loadBook(name);
                if (Array.isArray(book) || (book?.entries && typeof book.entries==='object')) {
                    watchLore?.(book);
                    pushEntries(name,Array.isArray(book) ? book : normalizeEntryList(book));
                    collected.bookRead=true;
                } else collected.incomplete = true;
            } catch {
                collected.incomplete = true;
            }
        }
    }

    if (bookNames.size && typeof loadBook !== 'function') collected.incomplete = true;
    // V2 角色卡内嵌 character_book 兜底（当尚未导出为独立世界书或未命中时）
    if (embeddedBook && !excluded.has(embeddedBook.name)) {
        watchLore?.(embeddedBook);
        pushEntries(embeddedBook.name || '(embedded)', normalizeEntryList(embeddedBook));
        if (embeddedBook.entries && typeof embeddedBook.entries==='object') collected.bookRead=true;
    }

    return collected;
}

// A book can disambiguate a name in an actual excerpt; it is never
// itself evidence that the character witnessed the event. Only explicit,
// unique alias fields on a single named profile are eligible.
export function indexedLoreCatalog(entries) {
    const owners = new Map(), people = new Set();
    for (const entry of entries || []) {
        if (!entry?.content || STAGE_GATED_HEADING_RE.test(entry.comment || '')) continue;
        const clean = partitionLore(entry.content).text;
        const headers = [...new Set(clean.split(/\r?\n/u).map(line => profileOwner(line)).filter(Boolean))];
        if (headers.length > 1 && headers.length <= 8) {
            for (const h of headers) {
                if (h && /^[\p{L}·]{2,32}$/u.test(h) && !isGenericTitleAlias(h)) people.add(h);
            }
        }
        const owner = headers.length === 1 ? headers[0] :
            !headers.length && entry.keys?.includes(entry.comment) ? entry.comment : '';
        if (!owner || !/^[\p{L}·]{2,32}$/u.test(owner) || isGenericTitleAlias(owner)) continue;
        people.add(owner);
        const aliases = heuristicExtractProfileFromLore(owner, personSection(clean, owner, entry.keys)).aliases;
        for (const a of aliases) {
            if (a.length < 2 || !/^[\p{L}·]{2,24}$/u.test(a) || a === owner || /^(?:自己|主角|玩家|user|you)$/iu.test(a)) continue;
            if (!owners.has(a)) owners.set(a, owner);
            else if (owners.get(a) !== owner) owners.set(a, null);
        }
    }
    const aliases = new Map([...owners].filter(([alias, id]) => id && !people.has(alias)));
    return { people, aliases };
}

export function indexedLoreNames(entries) {
    return indexedLoreCatalog(entries).aliases;
}

/**
 * 针对单个刚登场的角色，从设定世界书中定向筛选最匹配的 1~3 条人物条目。
 */
export function matchLoreEntriesForNpc(entries = [], npcName = '', aliases = [], { maxEntries = 3, maxChars = 3200, matchNames = true, userName = '', charName = '' } = {}) {
    const cleanName = String(npcName || '').trim();
    if (!cleanName || !Array.isArray(entries) || !entries.length) {
        return { matched: [], combinedText: '', hash: '' };
    }
    const nameLower = cleanName.toLowerCase();
    const aliasTerms = (Array.isArray(aliases) ? aliases : [])
        .map(a => String(a || '').trim())
        .filter(a => a && a.length >= 2 && !isGenericTitleAlias(a))
        .map(a => a.toLowerCase());
    const resolveMeta = s => (userName || charName) ? resolveLorePlaceholders(s, { userName, charName }) : String(s || '');

    const scored = [];
    for (const entry of entries) {
        const resolvedComment = resolveMeta(entry.comment || '');
        const resolvedKeys = (entry.keys || []).map(resolveMeta);
        const resolvedContent = resolveMeta(entry.content || '');
        const commentLower = resolvedComment.toLowerCase();
        const keysLower = resolvedKeys.map(k => k.toLowerCase());
        const contentLower = resolvedContent.toLowerCase();
        let score = 0;

        if (commentLower === nameLower || keysLower.includes(nameLower)) score += 100;
        else if (commentLower.includes(nameLower)) score += 70;
        else if (keysLower.some(k => k.includes(nameLower) || (nameLower.length >= 2 && k.length >= 2 && nameLower.includes(k)))) score += 55;

        for (const al of aliasTerms) {
            if (commentLower === al || keysLower.includes(al)) { score += 50; break; }
            if (commentLower.includes(al)) { score += 30; break; }
        }

        // 若标题和关键词均未命中，只有当正文以明确人物条目口吻高频提及该角色名才给低分兜底
        if (score === 0 && nameLower.length >= 2) {
            const hits = contentLower.split(nameLower).length - 1;
            if (hits >= 3) score += Math.min(28, 12 + hits * 3);
        }

        // A generic cast book often uses only "姓名" and no activation
        // keys. Admit the matching section for profile backfill only.
        const named=matchNames && contentLower.includes(nameLower) &&
            partitionLore(resolvedContent).text.split(/\r?\n/u).some(line=>
                profileOwner(line,new Set([cleanName]))===cleanName);
        if (named) score=Math.max(score,80);
        if (score > 0) {
            scored.push({ entry, resolvedComment, resolvedKeys, resolvedContent, score, named });
        }
    }

    scored.sort((a, b) => (b.score - a.score) || (a.entry.content.length - b.entry.content.length));
    const picked = [], stages = [], rawCatalog = [], abilities = new Set();
    let used = 0;
    for (const { entry, resolvedComment, resolvedKeys, resolvedContent, named } of scored) {
        if (picked.length >= maxEntries && !STAGE_GATED_HEADING_RE.test(resolvedComment || '')) break;
        // Do not even expose gated text as a title, prompt or cache key.
        const title=resolvedComment || resolvedKeys?.slice(0, 3).join('/') || '未命名';
        const gated=STAGE_GATED_HEADING_RE.test(title);
        const own = resolvedComment.toLowerCase() === nameLower ||
            (Array.isArray(resolvedKeys) && resolvedKeys.some(k => String(k || '').trim().toLowerCase() === nameLower));
        const belongsToNpc = own || named || resolvedComment.toLowerCase().includes(nameLower);
        const clean=partitionLore(resolvedContent,gated);
        // Scope both the heuristic and the optional model's input. A single
        // named character entry may still include the name as its first line.
        const scoped=personSection(clean.text,cleanName,resolvedKeys,aliases);
        if (own && stages.length<16) stages.push(...clean.stages.slice(0,16-stages.length));
        if (belongsToNpc && rawCatalog.length < 16) {
            if (gated) {
                const body = personSection(resolvedContent, cleanName, resolvedKeys, aliases).trim();
                if (body) {
                    const stOrder = parseStageOrderFromLabel(title, rawCatalog.length + 2);
                    const stLabel = cleanStageHeadingLabel(title, cleanName) || `阶段 ${stOrder}`;
                    const triggerLine = body.split(/\r?\n/u).map(l => l.trim())
                        .find(l => /^(?:解锁|触发|进入)?条件[：:]/u.test(l)) || '';
                    const trigger = triggerLine.replace(/^(?:解锁|触发|进入)?条件[：:]\s*/u, '').replace(/[。！]$/u, '').trim().slice(0, 120);
                    const stageBody = body.split(/\r?\n/u).filter(l => !/^(?:解锁|触发|进入)?条件[：:]/u.test(l.trim())).join('\n').trim().slice(0, 1600);
                    if (stageBody) {
                        const summaryHash = fnv1aHex(`${stLabel}\n${stageBody}`);
                        rawCatalog.push({
                            id: `st_${stOrder}_${summaryHash.slice(0, 6)}`,
                            order: stOrder,
                            label: stLabel,
                            trigger,
                            rawText: stageBody,
                            fields: extractStageLocalFields(cleanName, stageBody, { userName, charName }),
                            relations: extractStageLocalRelations(cleanName, stageBody),
                            fromSeparateEntry: true,
                            entryTitle: title,
                            summaryHash,
                            literalAutoEligible: false
                        });
                    }
                }
            } else if (clean.stageCatalog?.length) {
                for (const item of clean.stageCatalog) {
                    if (rawCatalog.length >= 16) break;
                    const scopedStage = personSection(item.rawText || '', cleanName, resolvedKeys, aliases).trim() || item.rawText || '';
                    const fields = item.fields && Object.keys(item.fields).length
                        ? item.fields
                        : extractStageLocalFields(cleanName, scopedStage, { userName, charName });
                    rawCatalog.push({
                        ...item,
                        rawText: scopedStage.slice(0, 1600),
                        fields,
                        relations: extractStageLocalRelations(cleanName, scopedStage)
                    });
                }
            }
        }
        if (picked.length >= maxEntries) continue;
        const headerOverhead = `【世界书条目：${title}】\n`.length + (picked.length ? 2 : 0);
        const avail = maxChars - used - headerOverhead;
        if (avail < 80) continue;
        const snippet = scoped.slice(0, avail);
        if (!snippet) continue;
        // Mention count and aliases can help find context but cannot give
        // the target a different character’s labeled ability.
        if (own) {
            for (const a of heuristicExtractProfileFromLore(cleanName,snippet).abilities) abilities.add(a);
        }
        // Preserve v2 cache keys for unchanged sources, including implicit
        // UIDs. An implicit UID must not fingerprint a hidden stage.
        const uid=entry.uid===entry.comment+'|'+fnv1aHex(entry.content)
            ? entry.comment+'|'+fnv1aHex(clean.text) : entry.uid;
        picked.push({ ...entry, comment: resolvedComment || entry.comment, keys: resolvedKeys, uid, content:snippet, snippet, own, ...(named && {named:true}) });
        used += headerOverhead + snippet.length;
    }

    const stageCatalog = normalizeStageCatalog(rawCatalog);

    const combinedText = picked
        .map(e => '【世界书条目：'+(e.comment || e.keys?.slice(0, 3).join('/') || '未命名')+'】\n'+e.snippet)
        .join('\n\n');
    const hash = picked.length
        ? fnv1aHex(picked.map(e => [e.book,e.uid,e.snippet].join(':')).join('\n---\n'))
        : '';

    return { matched: picked, combinedText, hash, stages, stageCatalog, abilities:[...abilities].slice(0,6) };
}

const STAGE_GATED_HEADING_RE = /(?:阶段\s*(?:[2-9二三四五六七八九十]|\d{2,})|第\s*(?:[2-9二三四五六七八九十]|\d{2,})\s*(?:阶段|章|幕|部)|后期|中后期|终局|结局|黑化|觉醒后|高好感|好感(?:度)?\s*[>=≥＞＝]|恋爱线|攻略后|隐藏线|分歧路线|分支|未来|成年后|变故后|真相揭晓|(?:phase|stage)\s*(?:[2-9]|\d{2,})|\bending\b|bad\s*end|true\s*end|\broute\b|after\s+timeskip)/i;
const STAGE_INITIAL_HEADING_RE = /^(?:#{1,6}\s*|【|\[)?((?:初始阶段|阶段\s*[1一]|第\s*[1一]\s*(?:阶段|章|幕|部)|(?:phase|stage)\s*1)(?:[\s·:：\-—（(][^】\]\r\n]{1,36})?)(?:】|\]|[：:])?$/iu;
const STAGE_GATED_LINE_RE = /(?:条件[：:]|解锁|触发后|最终会|将(?:来)?会)/i;

const STAGE_CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function parseStageOrderFromLabel(label, fallback = 2) {
    const s = String(label || '').trim();
    const numMatch = s.match(/(?:阶段|phase|stage)\s*(\d+|[一二三四五六七八九十])/iu)
        || s.match(/第\s*(\d+|[一二三四五六七八九十])\s*(?:阶段|章|幕|部)/u);
    if (numMatch) {
        const raw = numMatch[1];
        if (/^\d+$/.test(raw)) return Math.max(1, Number(raw));
        if (STAGE_CN_NUM[raw]) return STAGE_CN_NUM[raw];
    }
    if (/初始|初遇|前期|常态|第一/u.test(s)) return 1;
    if (/结局|终局|最终|ending|true\s*end|bad\s*end/iu.test(s)) return Math.max(fallback, 4);
    return Math.max(2, fallback);
}

function cleanStageHeadingLabel(rawLine, npcName = '') {
    let s = String(rawLine || '')
        .replace(/^[#＃\s•\-*·]+/u, '')
        .replace(/^[【\[（(]+|[】\]）) ：:]+$/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (npcName) {
        const escaped = String(npcName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(`^${escaped}[\\s·\\-—_:：/／]+`, 'iu'), '').trim();
    }
    return s.slice(0, 48);
}

function extractStageLocalRelations(npcName, stageRawText) {
    if (!stageRawText || !String(stageRawText).trim()) return [];
    const lines = String(stageRawText).split(/\r?\n/u)
        .filter(l => !/^(?:解锁|触发|进入)?条件[：:]/u.test(l.trim()))
        .join('\n');
    return extractHeuristicRelationsFromLore(npcName, lines);
}

export function extractStageLocalFields(npcName, stageRawText, { userName = '', charName = '' } = {}) {
    const out = {};
    const raw = String(stageRawText || '').trim();
    if (!raw) return out;
    const resolved = (userName || charName) ? resolveLorePlaceholders(raw, { userName, charName }) : raw;
    const cleanedLines = resolved.split(/\r?\n/u)
        .map(l => l.trim())
        .filter(l => l && !/^(?:解锁|触发|进入)?条件[：:]/u.test(l) && !/^[#＃【\[]/u.test(l));
    const body = cleanedLines.join('\n');
    if (!body) return out;
    const structured = staticProfileFields(body, { structured: true });
    for (const k of ['identity', 'role', 'affiliation', 'appearance', 'publicTraits']) {
        if (structured[k] && !isProfileHeading(structured[k])) out[k] = structured[k].slice(0, 140);
    }
    const labelMap = {
        身份: 'identity', 出身: 'identity', 身世: 'identity', 定位: 'identity',
        职业: 'role', 职务: 'role', 职位: 'role', 职称: 'role', 头衔: 'role',
        所属势力: 'affiliation', 势力: 'affiliation', 阵营: 'affiliation', 组织: 'affiliation', 所属: 'affiliation',
        自称: 'selfTitle', 自我称谓: 'selfTitle', 第一人称自称: 'selfTitle', 第一人称: 'selfTitle',
        外貌: 'appearance', 装扮: 'appearance', 穿戴: 'appearance', 服饰: 'appearance', 形象: 'appearance',
        性格: 'publicTraits', 公开印象: 'publicTraits', 印象: 'publicTraits', 态度: 'publicTraits', 表现: 'publicTraits',
        处境: 'status', 状态: 'status', 现状: 'status', 近况: 'status', 当前处境: 'status',
        私密: 'privateTraits', 隐私: 'privateTraits', 内心: 'privateTraits', 秘密: 'privateTraits', 底细: 'privateTraits', 内在底细: 'privateTraits'
    };
    const keyRe = new RegExp(`^(?:[•\\-*·【\\[]\\s*)?(${Object.keys(labelMap).join('|')})\\s*[：:】\\]][ \\t]*(.{1,140})$`, 'u');
    for (const line of cleanedLines) {
        const m = keyRe.exec(line);
        if (!m) continue;
        const field = labelMap[m[1]];
        const rawVal = m[2].replace(/[*_`]/g, '').trim().slice(0, 140);
        if (!field || !rawVal || isProfileHeading(rawVal) || STAGE_GATED_LINE_RE.test(rawVal)) continue;
        if (field === 'selfTitle') {
            const norm = normalizeLoreSelfTitle(rawVal);
            if (norm && !out.selfTitle) out.selfTitle = norm;
            continue;
        }
        if (rawVal.length < 2) continue;
        if (!out[field]) out[field] = rawVal;
    }
    return out;
}

function normalizeStageCatalog(rawCatalog) {
    if (!Array.isArray(rawCatalog) || !rawCatalog.length) return [];
    const hasLater = rawCatalog.some(s => (s?.order ?? 2) >= 2);
    if (!hasLater) return [];
    const dedup = [];
    const seen = new Set();
    for (const st of rawCatalog) {
        if (!st || !st.label) continue;
        const key = `${st.order}:${st.label.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        dedup.push(st);
    }
    dedup.sort((a, b) => (a.order - b.order));
    if (!dedup.some(s => s.order === 1)) {
        dedup.unshift({
            id: 'st_1_initial',
            order: 1,
            label: '初始阶段',
            isInitial: true,
            trigger: '',
            rawText: '',
            fields: {},
            relations: [],
            summaryHash: 'initial',
            literalAutoEligible: false
        });
    }
    return dedup.slice(0, 12);
}

// Future material is local only. An explicit, literal unlock clause is
// eligible for a second, independent check against the character's action.
// Even after activation a stage cannot grant an alias or an ability.
function partitionLore(rawText, gatedEntry=false) {
    const kept=[], stages=[], stageCatalog=[];
    let stage=gatedEntry ? [] : null, explicit=false, stageHeading='';
    let initialStage = null;
    let nextAutoOrder = 2;
    const finishInitial = () => {
        if (!initialStage || !initialStage.lines.length) { initialStage = null; return; }
        const body = initialStage.lines.join('\n').trim().slice(0, 1600);
        if (body) {
            const summaryHash = fnv1aHex(`${initialStage.label}\n${body}`);
            stageCatalog.push({
                id: `st_1_${summaryHash.slice(0, 6)}`,
                order: 1,
                label: initialStage.label,
                isInitial: true,
                trigger: '',
                rawText: body,
                fields: {},
                relations: [],
                summaryHash,
                literalAutoEligible: false
            });
        }
        initialStage = null;
    };
    const finish=()=>{
        if (!stage?.length) return;
        const rawLabel = cleanStageHeadingLabel(stageHeading) || `阶段 ${nextAutoOrder}`;
        const order = parseStageOrderFromLabel(rawLabel, nextAutoOrder);
        if (order >= nextAutoOrder) nextAutoOrder = order + 1;
        const firstTrigger = stage[0].match(/^(?:解锁条件|触发条件|进入条件|触发|条件)[：:]\s*([^<>“”「」]{2,120})[。！]?$/u)?.[1]?.trim() || '';
        const bodyLines = firstTrigger ? stage.slice(1) : stage.slice();
        const rawBody = bodyLines.join('\n').trim().slice(0, 1600);
        const summaryHash = rawBody ? fnv1aHex(`${rawLabel}\n${rawBody}`) : '';
        const stageId = summaryHash ? `st_${order}_${summaryHash.slice(0, 6)}` : '';

        let literalValid = false;
        const strictFields = {};
        if (explicit) {
            const trigger=stage[0].match(/^(?:解锁条件|触发条件|触发)[：:]\s*([^，,；;。！？<>“”「」]{4,88})[。！]?$/u)?.[1];
            if (trigger && !stage.slice(1).some(line=>STAGE_GATED_LINE_RE.test(line))) {
                for (const row of stage.slice(1)) {
                    const m=/^(职业|职务|外貌|性格|公开印象|处境|状态|自称)[：:]\s*([^<>{}]{1,80})$/u.exec(row);
                    if(!m || /秘密|私下|隐藏|暗中|底细|隐瞒|真实身份|尚未|将会|也许|可能|如果/.test(m[2])) continue;
                    const key=({职业:'role',职务:'role',外貌:'appearance',性格:'publicTraits',公开印象:'publicTraits',处境:'status',状态:'status',自称:'selfTitle'})[m[1]];
                    if (key==='selfTitle') {
                        const norm=normalizeLoreSelfTitle(m[2]);
                        if (norm) strictFields.selfTitle=norm;
                    } else if (m[2].length>=2) {
                        strictFields[key]=m[2];
                    }
                }
                if (Object.keys(strictFields).length) {
                    literalValid = true;
                    stages.push({
                        trigger,
                        fields: strictFields,
                        stageId,
                        stageLabel: rawLabel,
                        stageOrder: order
                    });
                }
            }
        }
        if (!gatedEntry && stageHeading && rawBody) {
            stageCatalog.push({
                id: stageId,
                order,
                label: rawLabel,
                trigger: firstTrigger,
                rawText: rawBody,
                fields: literalValid ? { ...strictFields } : {},
                relations: [],
                summaryHash,
                literalAutoEligible: literalValid
            });
        }
    };
    for (const line of String(rawText || '').split(/\r?\n/)) {
        const value=line.trim();
        if(!value) {
            if (!stage) {
                kept.push(line);
                if (initialStage) initialStage.lines.push(line);
            }
            continue;
        }
        // A nested heading such as “### 技能” is still part of the gate.
        const heading=/^(?:【世界书条目[：:]|(?:#{1,6}\s*|【|\[)(?:基础设定|常态|初始设定|通用设定|初始阶段|阶段一|第一阶段)(?:】|\]|$))/u.test(value);
        const initStageMatch = !gatedEntry && STAGE_INITIAL_HEADING_RE.exec(value);
        if (STAGE_GATED_HEADING_RE.test(value) || (!stage && /^(?:解锁|触发)?条件[：:]/u.test(value))) {
            finishInitial();
            finish();
            stage=[];
            stageHeading = STAGE_GATED_HEADING_RE.test(value) ? value : (stageHeading || '后续阶段');
            if (!STAGE_GATED_HEADING_RE.test(value)) stage.push(value);
            explicit=!gatedEntry && /^(?:#{1,6}\s*|【|\[)?(?:阶段\s*(?:[二三四五六七八九十]|[2-9]|\d{2,})|第(?:[二三四五六七八九十]|[2-9]|\d{2,})阶段)(?:(?:[：:]\s*[^】\]\n]{1,20})?(?:】|\])?|[：:])?$/u.test(value) && !/好感|恋|爱|线|结局|路线|隐藏|秘密|剧透|分支|黑化|堕落/.test(value);
        } else if (stage && (!heading || gatedEntry) && !initStageMatch) {
            stage.push(value);
        } else {
            if ((heading || initStageMatch) && stage) { finish(); stage=null; stageHeading=''; }
            if (initStageMatch) {
                finishInitial();
                initialStage = { label: cleanStageHeadingLabel(initStageMatch[1]) || '阶段一', lines: [] };
            } else if (heading) {
                finishInitial();
            } else if (initialStage && !STAGE_GATED_LINE_RE.test(value)) {
                initialStage.lines.push(line);
            }
            if (!STAGE_GATED_LINE_RE.test(value)) kept.push(line);
        }
    }
    finishInitial();
    finish();
    return {text:kept.join('\n').trim(),stages,stageCatalog};
}

function stripStageGatedLoreSections(rawText) {
    return partitionLore(rawText).text;
}

const LORE_REL_BOND_LIST = '师徒|师尊|师父|师兄|师姐|师弟|师妹|徒弟|弟子|导师学生|导师|同门|同窗|同学|学长学姐|学长|学姐|学弟|学妹|室友|邻居|房东租客|房东|租客|上司下属|上司|下属|同事|合伙人|搭档|雇主雇员|雇主|医患|客户|保镖雇主|保镖|仇敌|死敌|宿敌|死对头|竞争对手|政敌|情敌|猎人与猎物|监视与被监视|看守与囚徒|挟制与被挟制|旧主叛徒|弑亲仇人|盟友|挚友|闺蜜|好友|密友|战友|队友|同伴|交易对象|金主|线人|情报贩子|共犯|帮凶|庇护者|债主债务人|债主|互相利用|恋人|夫妻|道侣|未婚夫妻|未婚妻|未婚夫|暗恋|单恋|暧昧对象|前任|旧爱|白月光|替身|契约伴侣|欢喜冤家|单向执念|主仆|旧主|救命恩人|恩人|青梅竹马|发小|家族世交|联姻|义兄妹|义兄|义妹|养父母|监护人|兄妹|姐弟|父子|母女|亲人|故友|故人|旧识|失散重逢|一面之缘|对手|手下|宿怨';
const LORE_REL_BOND_RE = new RegExp(`(${LORE_REL_BOND_LIST})`, 'u');
const LORE_REL_BOND_LINE_RE = new RegExp(`^(?:[•\\-*·]\\s*)?(${LORE_REL_BOND_LIST})\\s*[：:]\\s*([\\p{L}\\d·]{2,16})(?:[（(，,、：:\\s]+(.{1,100}))?$`, 'u');
const LORE_REL_ROLE_PAIR_RE = new RegExp(`^(${LORE_REL_BOND_LIST})\\s*([\\p{L}\\d·]{2,16})(?:[（(，,\\s]+(.+))?$`, 'u');
const LORE_REL_STANCE_RE = /(信任|信赖|依赖|倾慕|爱慕|暗恋|爱护|护短|敬重|敬畏|崇拜|亲近|友善|温和|客气|冷淡|疏离|戒备|警惕|提防|防备|忌惮|怀疑|嫌弃|厌恶|反感|憎恨|痛恨|敌视|仇视|敌对|矛盾|复杂|傲娇|口硬心软|忠诚|愧疚|偏执|占有欲|亲密|宠爱)/u;
const LORE_REL_BAD_TARGET_RE = /^(?:众人|所有人|他人|外人|陌生人|大家|旁人|自己|本人|世界|人类|宗门|无|暂无|未知|其他|其余|同门|门人|弟子|百姓|世人|主角团|主角们|众女|众人皆)$/u;
const LORE_REL_SECTION_HEAD_RE = /^(?:#{1,6}\s*|【|\[)?(?:人际关系|人物关系|关系网|主要关系|人际|关系)(?:】|\]|[：:])?$/u;

function cleanLoreRelationTarget(rawTarget, npcName = '') {
    const t = String(rawTarget || '')
        .replace(/^[\s•\-*·「『"'\[\(（]+|[\s」』"'\])）:：,，;；。！？]+$/gu, '')
        .replace(/^(?:对|与|和|向|跟)/u, '')
        .replace(/(?:的)?(?:关系|态度|印象|看法)$/u, '')
        .replace(/的$/u, '')
        .trim();
    if (!t || t.length < 2 || t.length > 24) return '';
    if (!/^[\p{L}\d·_\-\s]{2,24}$/u.test(t)) return '';
    if (t.toLowerCase() === String(npcName || '').trim().toLowerCase()) return '';
    if (LORE_REL_BAD_TARGET_RE.test(t) || isGenericTitleAlias(t)) return '';
    return t;
}

function parseLoreRelationDesc(rawDesc, presetKind = '') {
    const desc = String(rawDesc || '')
        .replace(/[*_`]/g, '')
        .replace(/^[\s：:（(【\[]+|[\s）)】\]]+$/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!desc || STAGE_GATED_LINE_RE.test(desc)) return null;
    const bondMatch = LORE_REL_BOND_RE.exec(desc);
    const kind = (presetKind || bondMatch?.[1] || '').trim().slice(0, 32);
    const stanceMatch = LORE_REL_STANCE_RE.exec(desc);
    const stance = (stanceMatch?.[1] || '').trim().slice(0, 40);
    const stripped = desc
        .replace(kind || '\0', '')
        .replace(stance || '\0', '')
        .replace(/^[\s，,、。；;·\/\-—（）()]+|[\s，,、。；;·\/\-—（）()]+$/gu, '');
    const note = stripped.length >= 2 ? desc.slice(0, 96) : (kind || stance ? '' : desc.slice(0, 96));
    if (!kind && !stance && !note) return null;
    const polarity = inferRelationPolarity({ kind, stance, note });
    return { kind, stance, polarity, trust: '', note };
}

export function extractHeuristicRelationsFromLore(npcName, combinedText) {
    const text = stripStageGatedLoreSections(combinedText);
    if (!text.trim()) return [];
    const results = [];
    const seen = new Set();
    const pushRel = (rawTarget, rawDesc, presetKind = '') => {
        if (results.length >= 6) return;
        const target = cleanLoreRelationTarget(rawTarget, npcName);
        if (!target) return;
        const key = target.toLowerCase();
        if (seen.has(key)) return;
        const parsed = parseLoreRelationDesc(rawDesc, presetKind);
        if (!parsed) return;
        seen.add(key);
        results.push({ target, ...parsed });
    };

    const lines = text.split(/\r?\n/u);
    let inRelSection = false;
    let relSectionDepth = 0;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || STAGE_GATED_LINE_RE.test(line)) continue;
        const headDepth = line.match(/^[#＃]{1,6}/u)?.[0].length || (/^[【\[]/u.test(line) ? 1 : 0);
        if (LORE_REL_SECTION_HEAD_RE.test(line)) {
            inRelSection = true;
            relSectionDepth = headDepth || 1;
            continue;
        }
        if (inRelSection && headDepth && headDepth <= relSectionDepth && !/^(?:[•\-*·]\s*)?【/.test(line)) {
            inRelSection = false;
            relSectionDepth = 0;
        }

        // Pattern 1: Explicit named-target field anywhere: 与X的关系：... / 对X的态度：...
        const explicitTarget = /^(?:[•\-*·【\[]\s*)?(?:与|和|对)([\p{L}\d·]{2,16}?)(?:的)?(?:关系|态度|印象|看法)\s*[：:】\]][ \t]*(.{2,140})$/u.exec(line);
        if (explicitTarget) {
            pushRel(explicitTarget[1], explicitTarget[2]);
            continue;
        }

        // Pattern 1b & 1c: Explicit outgoing & incoming address-form clauses (supports multiple clauses per line separated by ；/;/。)
        const addrClauses = line.split(/[。；;]+/u).map(s => s.trim()).filter(Boolean);
        let matchedAddrClause = false;
        for (const clause of addrClauses) {
            const explicitAddr = /(?:^|[，,\s•\-*·【\[])(?:对([\p{L}\d·{}]{2,18}?)的?称呼\s*[：:】\]][ \t]*[「“『"]?([^」”』"，。！？；;：:\r\n]{1,16})[」”』"]?|(?<!自)称呼?([\p{L}\d·{}]{2,18}?)(?:为|作)\s*[：:]?\s*[「“『"]?([^」”』"，。！？；;：:\r\n]{1,16})[」”』"]?)$/u.exec(clause);
            if (explicitAddr) {
                const rawT = explicitAddr[1] || explicitAddr[3];
                const rawA = cleanAddressForm(explicitAddr[2] || explicitAddr[4] || '');
                const target = cleanLoreRelationTarget(rawT, npcName);
                if (target && rawA) {
                    const existing = results.find(r => r.direction !== 'incoming' && r.target.toLowerCase() === target.toLowerCase());
                    if (existing) existing.addressAs = rawA.slice(0, 16);
                    else if (results.length < 8) {
                        seen.add(target.toLowerCase());
                        results.push({ target, kind: '', stance: '', polarity: '', note: '', addressAs: rawA.slice(0, 16) });
                    }
                    matchedAddrClause = true;
                }
                continue;
            }
            const reverseAddr = /(?:^|[，,\s•\-*·【\[])(?:([\p{L}\d·{}]{2,18}?)(?:平时|常|习惯|私下)?(?:(?<!自)称呼?其(?:为|作)\s*[：:]?\s*|(?<!自)称呼?[他她](?:为|作)\s*[：:]?\s*|(?:叫|喊|唤)[他她](?:作|为)?\s*[：:]?\s*|对[他她其]的?称呼\s*[：:】\]][ \t]*)|被([\p{L}\d·{}]{2,18}?)(?:称呼?为|称作|叫做|叫作|唤作|喊作)\s*[：:]?\s*)[「“『"]?([^」”』"，。！？；;：:\r\n]{1,16})[」”』"]?$/u.exec(clause);
            if (reverseAddr) {
                const rawFrom = reverseAddr[1] || reverseAddr[2];
                const rawA = cleanAddressForm(reverseAddr[3] || '');
                const fromTarget = cleanLoreRelationTarget(rawFrom, npcName);
                if (fromTarget && rawA) {
                    const inKey = `in:${fromTarget.toLowerCase()}`;
                    const existingIn = results.find(r => r.direction === 'incoming' && r.target.toLowerCase() === fromTarget.toLowerCase());
                    if (existingIn) existingIn.addressAs = rawA.slice(0, 16);
                    else if (!seen.has(inKey) && results.length < 8) {
                        seen.add(inKey);
                        results.push({ target: fromTarget, direction: 'incoming', kind: '', stance: '', polarity: '', note: '', addressAs: rawA.slice(0, 16) });
                    }
                    matchedAddrClause = true;
                }
            }
        }
        if (matchedAddrClause) continue;

        // Pattern 2: Bond-role labeled line: 师尊：陆沉（敬畏） / 室友：苏青（关系不错）
        const bondLine = LORE_REL_BOND_LINE_RE.exec(line);
        if (bondLine) {
            pushRel(bondLine[2], bondLine[3] || bondLine[1], bondLine[1]);
            continue;
        }

        // Pattern 3: Generic relation list field: 人物关系：陆沉（师尊，敬重）；血玲珑（死敌）
        const listField = /^(?:[•\-*·【\[]\s*)?(?:人际关系|人物关系|关系网|主要关系)\s*[：:】\]][ \t]*(.{2,200})$/u.exec(line);
        if (listField) {
            for (const seg of listField[1].split(/[;；]+/u)) {
                const s = seg.trim();
                if (!s) continue;
                const pair = /^(?:对|与)?([\p{L}\d·]{2,16})\s*(?:[：:（(]\s*(.+?)[）)]?|[（(]\s*(.+?)\s*[）)])$/u.exec(s);
                if (pair) {
                    pushRel(pair[1], pair[2] || pair[3]);
                    continue;
                }
                const rolePair = LORE_REL_ROLE_PAIR_RE.exec(s);
                if (rolePair) pushRel(rolePair[2], rolePair[3] || rolePair[1], rolePair[1]);
            }
            continue;
        }

        // Pattern 4: Bullet entries inside a dedicated relation section
        if (inRelSection) {
            const bullet = /^(?:[•\-*·\d.、]+\s*)?(?:对|与)?([\p{L}\d·]{2,16})(?:\s*[（(]([^）)]{1,32})[）)])?\s*[：:]\s*(.{2,120})$/u.exec(line);
            if (bullet) {
                const desc = bullet[2] ? `${bullet[2]}，${bullet[3]}` : bullet[3];
                pushRel(bullet[1], desc);
                continue;
            }
            const parenBullet = /^(?:[•\-*·\d.、]+\s*)?([\p{L}\d·]{2,16})\s*[（(]([^）)]{2,100})[）)]$/u.exec(line);
            if (parenBullet) {
                pushRel(parenBullet[1], parenBullet[2]);
            }
        }
    }
    return results;
}

/**
 * 零 API 成本本地启发式静态骨架抽取（当用户未配置副 API 时兜底提取结构化槽位）。
 * 严格跳过带阶段/好感/结局/后期条件的区块与行，且保守省略易随剧情变动的 status，避免无副模型时误剧透未来阶段。
 */
export function heuristicExtractProfileFromLore(npcName, combinedText) {
    const text = stripStageGatedLoreSections(combinedText);
    const out = {
        identity: '',
        role: '',
        affiliation: '',
        selfTitle: '',
        appearance: '',
        status: '',
        publicTraits: '',
        privateTraits: '',
        aliases: [],
        abilities: [],
        relations: []
    };
    if (!text.trim()) return out;

    const findField = (labels, minLen = 2) => {
        const re = new RegExp(`(?:^|[\\n\\r•\\-*·【\\[])\\s*(?:${labels})\\s*[：:】\\]][ \\t]*([^\\n\\r]{${minLen},140})`, 'i');
        const m = re.exec(text);
        if (!m) return '';
        const val = m[1].replace(/[*_`]/g, '').trim().slice(0, 140);
        if (!val || /^[#＃【\[]/u.test(val) || STAGE_GATED_LINE_RE.test(val)) return '';
        return val;
    };

    Object.assign(out, staticProfileFields(text));
    // Preserve the old role alias on cards with only one generic label.
    // When both are present the occupation must not replace the identity.
    const structured=staticProfileFields(text,{structured:true});
    if (structured.identity && structured.role) {
        out.identity=structured.identity;
        out.role=structured.role;
    }
    if (structured.affiliation) out.affiliation=structured.affiliation;

    const rawSelfTitle = findField('自称|自我称谓|第一人称自称|第一人称', 1);
    if (rawSelfTitle) {
        out.selfTitle = normalizeLoreSelfTitle(rawSelfTitle);
    }

    // Alias and ability evidence keeps the stricter single-line syntax.
    // Deliberately exclude 「称呼」 from aliases so interpersonal address forms stay on relations[].addressAs.
    const rawAliases = findField('别名|别称|外号|小名|昵称|代号|Alias|Nickname');
    if (rawAliases) {
        out.aliases = rawAliases
            .split(/[,，、/／;；\s]+/)
            .map(s => s.replace(/^["'「『（(]+|["'」』）)]+$/g, '').trim())
            .filter(s => s && s.length <= 20 && s.toLowerCase() !== String(npcName || '').trim().toLowerCase() && !isGenericTitleAlias(s) && !isAddressLikeAliasTerm(s))
            .slice(0, 6);
    }

    const rawAbilities = findField('专长|技能|特长|能力|擅长|Abilities|Skills');
    if (rawAbilities) {
        out.abilities = rawAbilities
            .split(/[,，、/／;；]+/)
            .map(s => s.trim())
            .filter(s => s && s.length <= 24)
            .slice(0, 6);
    }

    out.relations = extractHeuristicRelationsFromLore(npcName, text);

    return out;
}

// Read public details locally before deciding whether analysis is needed.
// Never apply a card pack's description to an individual in its cast.
export function localBackfillProfile(ctx,npcName,match) {
    const card=ctx.characters?.[ctx.characterId];
    const out={};
    const npcLower = String(npcName || '').toLowerCase();
    for (const entry of match.matched) {
        if (!entry.own && !entry.named && !(npcLower && String(entry.comment || '').toLowerCase().includes(npcLower))) continue;
        const snippet=resolveLorePlaceholders(entry.snippet,{userName:ctx.name1,charName:npcName});
        const fields=staticProfileFields(snippet,{structured:true});
        for (const [key,value] of Object.entries(fields)) out[key] ??= value;
    }
    if (card && String(card.data?.name || card.name || '').trim()===npcName) {
        const desc=card.data?.description || card.description;
        const traits=card.data?.personality || card.personality;
        if (typeof desc==='string' && !MECHANISM_BODY_RE.test(desc)) {
            const scopedDesc = personSection(stripStageGatedLoreSections(desc), npcName);
            const fields=staticProfileFields(scopedDesc,{structured:true});
            for (const [key,value] of Object.entries(fields)) out[key] ??= value;
            if (!out.selfTitle) {
                const m = /(?:^|[\n\r•\-*·【\[])\s*(?:自称|自我称谓|第一人称自称|第一人称)\s*[：:】\]][ \t]*([^\n\r]{1,80})/iu.exec(scopedDesc);
                if (m && !STAGE_GATED_LINE_RE.test(m[1])) {
                    const norm = normalizeLoreSelfTitle(m[1].replace(/[*_`]/g, '').trim());
                    if (norm) out.selfTitle = norm;
                }
            }
        }
        if (!out.publicTraits && typeof traits==='string' && !MECHANISM_BODY_RE.test(traits)) {
            const text=stripStageGatedLoreSections(traits);
            out.publicTraits=staticProfileFields(text).publicTraits || plainProfileField(text);
        }
    }
    return out;
}

export function extractLocalLoreSeed(ctx, npcName, aliases = [], entries = [], { allowAbilities = true, charName = '' } = {}) {
    const cleanName = String(npcName || '').trim();
    const userName = String(ctx?.name1 || '').trim();
    const match = matchLoreEntriesForNpc(entries, cleanName, aliases, { matchNames: true, userName, charName });
    const resolvedLoreText = resolveLorePlaceholders(match.combinedText, { userName, charName });
    const extracted = heuristicExtractProfileFromLore(cleanName, resolvedLoreText);
    const cardFields = localBackfillProfile(ctx, cleanName, match);
    const fields = ['identity', 'role', 'affiliation', 'selfTitle', 'appearance', 'status', 'publicTraits', 'privateTraits'];
    const usedVals = () => fields.map(k => extracted[k]).filter(Boolean);
    for (const key of ['role', 'identity', 'affiliation', 'selfTitle', 'appearance', 'publicTraits']) {
        if (!extracted[key] && cardFields[key] && !usedVals().includes(cardFields[key])) extracted[key] = cardFields[key];
    }
    if (!extracted.relations?.length) {
        const card = ctx?.characters?.[ctx?.characterId];
        if (card && String(card.data?.name || card.name || '').trim() === cleanName) {
            const desc = card.data?.description || card.description;
            if (typeof desc === 'string' && !MECHANISM_BODY_RE.test(desc)) {
                const resolvedDesc = resolveLorePlaceholders(desc, { userName, charName });
                extracted.relations = extractHeuristicRelationsFromLore(cleanName, personSection(resolvedDesc, cleanName));
            }
        }
    }
    extracted.abilities = allowAbilities ? (match.abilities || []) : [];
    if (userName || charName) {
        for (const field of fields) {
            if (typeof extracted[field] === 'string' && extracted[field]) {
                extracted[field] = resolveLorePlaceholders(extracted[field], { userName, charName });
            }
        }
        if (Array.isArray(extracted.relations)) {
            extracted.relations = extracted.relations.map(r => ({
                ...r,
                target: resolveLorePlaceholders(r.target, { userName, charName }),
                kind: resolveLorePlaceholders(r.kind, { userName, charName }),
                stance: resolveLorePlaceholders(r.stance, { userName, charName }),
                ...(r.addressAs ? { addressAs: resolveLorePlaceholders(r.addressAs, { userName, charName }) } : {}),
                note: resolveLorePlaceholders(r.note, { userName, charName })
            })).filter(r => cleanLoreRelationTarget(r.target, cleanName));
        }
    }
    const hasProfile = fields.some(k => extracted[k]) || extracted.aliases.length > 0 || extracted.abilities.length > 0;
    const fromCardOnly = !match.matched.length && (hasProfile || extracted.relations.length > 0);
    return { match, resolvedLoreText, extracted, hasProfile, fromCardOnly };
}

export function applyLoreRelationsToNpc(targetGraph, ownerId, relations, { floor = null, writeFloor = 0, originEvent = null, stageId = '', stageOrder = null } = {}) {
    if (!targetGraph || !ownerId || !Array.isArray(relations) || !relations.length) return 0;
    const owner = targetGraph.npcs.has(ownerId) ? ownerId : targetGraph.resolveNpcId?.(ownerId);
    const npc = owner ? targetGraph.npcs.get(owner) : null;
    if (!npc || targetGraph.isNpcArchived?.(owner) || targetGraph.findExcludedNpc?.(owner)) return 0;
    const lookupFloor = Number.isInteger(floor) ? floor : 0;
    const effWriteFloor = Number.isInteger(writeFloor) && writeFloor >= 0 ? writeFloor : 0;
    let applied = 0;
    for (const raw of relations) {
        if (!raw || typeof raw !== 'object') continue;
        const targetRaw = typeof raw.target === 'string' ? raw.target.trim() : '';
        if (!targetRaw) continue;
        const counterpart = targetGraph.resolveRelationTarget?.(targetRaw, lookupFloor) || targetGraph.resolveNpcId?.(targetRaw);
        if (!counterpart || counterpart === owner || !targetGraph.npcs.has(counterpart)) continue;
        if (targetGraph.findExcludedNpc?.(counterpart) || targetGraph.isNpcArchived?.(counterpart)) continue;
        const isIncoming = raw.direction === 'incoming';
        const edgeFrom = isIncoming ? counterpart : owner;
        const edgeTo = isIncoming ? owner : counterpart;
        const fromNpc = targetGraph.npcs.get(edgeFrom);
        if (!fromNpc) continue;
        const existingRec = fromNpc.relations?.[edgeTo];
        const existingRevs = Array.isArray(existingRec?.revisions) ? existingRec.revisions : [];
        if (existingRevs.some(rev => rev && rev.source === 'manual' && rev.remove)) continue;
        const higherFields = new Set();
        for (const rev of existingRevs) {
            if (!rev || rev.source === 'lorebook') continue;
            const next = rev.next || rev;
            for (const k of ['kind', 'stance', 'polarity', 'trust', 'addressAs', 'note']) {
                if (typeof next[k] === 'string' && next[k].trim()) higherFields.add(k);
            }
        }
        if (existingRec && !Array.isArray(existingRec.revisions)) {
            for (const k of ['kind', 'stance', 'polarity', 'trust', 'addressAs', 'note']) {
                if (typeof existingRec[k] === 'string' && existingRec[k].trim()) higherFields.add(k);
            }
        }
        const patch = {};
        if (!isIncoming) {
            if (typeof raw.kind === 'string' && raw.kind.trim() && !higherFields.has('kind')) patch.kind = raw.kind.trim().slice(0, 24);
            if (typeof raw.stance === 'string' && raw.stance.trim() && !higherFields.has('stance')) patch.stance = raw.stance.trim().slice(0, 40);
            if (typeof raw.polarity === 'string' && raw.polarity.trim() && !higherFields.has('polarity')) patch.polarity = raw.polarity.trim();
            if (typeof raw.trust === 'string' && raw.trust.trim() && !higherFields.has('trust')) patch.trust = raw.trust.trim().slice(0, 24);
            if (typeof raw.note === 'string' && raw.note.trim() && !higherFields.has('note')) patch.note = raw.note.trim().slice(0, 120);
        }
        const cleanedAddr = typeof raw.addressAs === 'string' ? cleanAddressForm(raw.addressAs) : '';
        if (cleanedAddr && !higherFields.has('addressAs')) patch.addressAs = cleanedAddr.slice(0, 16);
        if (!patch.kind && !patch.stance && !patch.polarity && !patch.trust && !patch.addressAs && !patch.note) continue;
        const current = targetGraph.getNpcRelationsAtFloor?.(edgeFrom, effWriteFloor, false)?.[edgeTo];
        if (current &&
            (!patch.kind || (current.kind || '') === patch.kind) &&
            (!patch.stance || (current.stance || '') === patch.stance) &&
            (!patch.polarity || (current.polarity || '') === patch.polarity) &&
            (!patch.trust || (current.trust || '') === patch.trust) &&
            (!patch.addressAs || (current.addressAs || '') === patch.addressAs) &&
            (!patch.note || (current.note || '') === patch.note)) continue;
        const res = targetGraph._writeRelation?.(edgeFrom, edgeTo, patch, {
            floor: effWriteFloor,
            originEvent: null,
            source: 'lorebook',
            ...(stageId ? { stageId } : {}),
            ...(Number.isInteger(stageOrder) && stageOrder > 0 ? { stageOrder } : {})
        });
        if (res?.changed) applied++;
    }
    return applied;
}

// Use only material attributable to this person. An exact named card can
// supply prose when the linked world book is empty or uses no field labels.
export function profileSettingSources(ctx,name,match) {
    const samples=[];
    const add=(text,card=false)=>{
        if (typeof text!=='string' || MECHANISM_BODY_RE.test(text)) return;
        const scoped=personSection(stripStageGatedLoreSections(resolveLorePlaceholders(text,
            {userName:ctx.name1,charName:name})),name);
        const lines=scoped.split(/\r?\n/u).map(s=>s.trim()).filter(line=>line && line.length<=480 &&
            !/[<>{}]|系统指令|提示词|剧情规则|输出格式|好感度|行动选项|(?:^|\s)(?:system|assistant|user)\s*:/iu.test(line));
        let current='',privateDepth=0;
        for (const line of lines) {
            const depth=line.match(/^[#＃]{1,6}/u)?.[0].length || (/^[【\[]/u.test(line)?1:0);
            if (privateDepth && depth && depth<=privateDepth) privateDepth=0;
            if (privateDepth) continue;
            // Keep a secret heading from being stripped off its contents
            // and accidentally turning the next line into a public fact.
            if (depth && /秘密|私密|隐藏|私下|未公开|内心|真相|真实身份|底细|隐私/u.test(line)) {
                privateDepth=depth;
                continue;
            }
            if (current.length+line.length>2100) break;
            current+=(current?'\n':'')+line;
        }
        if (current && !samples.some(s=>s.text===current)) samples.push({text:current,card});
    };
    const nameLower = String(name || '').toLowerCase();
    for (const entry of match.matched) {
        if (entry.own || entry.named || (nameLower && String(entry.comment || '').toLowerCase().includes(nameLower))) add(entry.snippet);
    }
    const card=ctx.characters?.[ctx.characterId];
    if (String(card?.data?.name || card?.name || '').trim()===name) {
        add(card.data?.description || card.description,true);
        add(card.data?.personality || card.personality,true);
    }
    let budget=3800;
    return samples.filter(s=>{if(s.text.length>budget)return false;budget-=s.text.length;return true;});
}

export function buildLoreProfileMessages(npcName, aliases = [], encounterText = '', combinedLoreText = '', customSystemRules = '') {
    const sys = typeof customSystemRules === 'string' && customSystemRules.trim()
        ? customSystemRules.trim()
        : DEFAULT_LORE_PROFILE_RULES;

    const user = [
        `目标角色：${npcName}${aliases.length ? `（已知别名：${aliases.join('、')}）` : ''}`,
        encounterText ? `\n【本局首次登场楼层语境（用于对齐当前阶段）】：\n${String(encounterText).slice(0, 900)}` : '',
        `\n【角色卡附带世界书相关条目】：\n${stripStageGatedLoreSections(combinedLoreText).slice(0, 3200)}`
    ].filter(Boolean).join('\n');

    return [
        { role: 'system', content: sys },
        { role: 'user', content: user }
    ];
}

function collectBalancedJson(text) {
    const out = [];
    let i = 0;
    while (i < text.length) {
        const start = text.indexOf('{', i);
        if (start < 0) break;
        let depth = 0;
        let inStr = false;
        let esc = false;
        let closed = -1;
        for (let j = start; j < text.length; j++) {
            const ch = text[j];
            if (inStr) {
                if (esc) esc = false;
                else if (ch === '\\') esc = true;
                else if (ch === '"') inStr = false;
                continue;
            }
            if (ch === '"') { inStr = true; continue; }
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) { closed = j; break; }
            }
        }
        if (closed < 0) break;
        try {
            const parsed = JSON.parse(text.slice(start, closed + 1));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
        } catch { /* keep scanning later candidates */ }
        i = closed + 1;
    }
    return out;
}

function extractBestJsonObject(raw, predicate = null) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const candidates = [];
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let m;
    while ((m = fenceRe.exec(s)) !== null) {
        candidates.push(...collectBalancedJson(m[1]));
    }
    if (!candidates.length) candidates.push(...collectBalancedJson(s));
    if (!candidates.length) return null;
    if (typeof predicate === 'function') {
        for (let i = candidates.length - 1; i >= 0; i--) {
            if (predicate(candidates[i])) return candidates[i];
        }
    }
    return candidates[candidates.length - 1];
}

export function parseLoreProfileResponse(rawText, npcName = '', { userName = '', charName = '', skipStageGateFilter = false } = {}) {
    const isProfileObj = (obj) => ['identity', 'role', 'affiliation', 'selfTitle', 'appearance', 'status', 'publicTraits', 'privateTraits', 'aliases', 'abilities', 'relations']
        .some(k => Object.hasOwn(obj, k));
    const parsed = extractBestJsonObject(rawText, isProfileObj);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const resolveText = (v) => (typeof v === 'string' && (userName || charName))
        ? resolveLorePlaceholders(v, { userName, charName })
        : v;
    const cleanStr = (v) => {
        const resolved = resolveText(v);
        return (typeof resolved === 'string' && !isProfileHeading(resolved) ? resolved.replace(/\s+/g, ' ').trim().slice(0, 140) : '');
    };
    const cleanList = (arr, filterGeneric = false) => (Array.isArray(arr) ? arr : [])
        .map(v => (typeof v === 'string' ? resolveText(v).trim() : ''))
        .filter(v => v && v.length <= 24 && v.toLowerCase() !== String(npcName || '').trim().toLowerCase() && (!filterGeneric || (!isGenericTitleAlias(v) && !isAddressLikeAliasTerm(v))))
        .slice(0, 8);
    const relations = [];
    const seenRel = new Set();
    if (Array.isArray(parsed.relations)) {
        for (const raw of parsed.relations) {
            if (!raw || typeof raw !== 'object' || relations.length >= 6) continue;
            const target = cleanLoreRelationTarget(resolveText(raw.target || raw.to || ''), npcName);
            if (!target) continue;
            const tKey = target.toLowerCase();
            if (seenRel.has(tKey)) continue;
            const kind = cleanStr(raw.kind).slice(0, 24);
            const stance = cleanStr(raw.stance).slice(0, 40);
            const trust = cleanStr(raw.trust).slice(0, 24);
            const addressAs = cleanAddressForm(resolveText(raw.addressAs || '')).slice(0, 16);
            const note = cleanStr(raw.note).slice(0, 96);
            if (!kind && !stance && !trust && !addressAs && !note) continue;
            if (!skipStageGateFilter && STAGE_GATED_LINE_RE.test(`${kind} ${stance} ${note} ${addressAs}`)) continue;
            const polarity = normalizeRelationPolarity(raw.polarity) || inferRelationPolarity({ kind, stance, trust, note });
            seenRel.add(tKey);
            relations.push({ target, kind, stance, polarity, trust, ...(addressAs ? { addressAs } : {}), note });
        }
    }
    return {
        identity: cleanStr(parsed.identity),
        role: cleanStr(parsed.role),
        affiliation: cleanStr(parsed.affiliation),
        selfTitle: normalizeLoreSelfTitle(resolveText(parsed.selfTitle || '')),
        appearance: cleanStr(parsed.appearance),
        status: cleanStr(parsed.status),
        publicTraits: cleanStr(parsed.publicTraits),
        privateTraits: cleanStr(parsed.privateTraits),
        aliases: cleanList(parsed.aliases, true),
        abilities: cleanList(parsed.abilities, false),
        relations
    };
}

export function buildLoreStageEvalMessages(npcName, currentStageLabel, lockedStages = [], storyFactsSummary = '', relationSummary = '') {
    const sys = [
        '你是角色设定阶段核验助手。请严格对照「已实际发生的剧情事实」与「当前人物关系」，判断角色是否已经明确进入了某个尚未解锁的世界书阶段。',
        '铁律：',
        '1. 宁缺毋滥：只有当已发生的剧情事实或已确立的关系进展**明确且充分地满足**该阶段的进入/解锁条件或标志事件时，才能返回该阶段的 id；禁止仅凭猜测、暗示、计划或未来可能发展提前解锁。',
        '2. 阶段按序推进，如同时满足多个连续阶段可返回已达到的最高阶段 id；若均未达到，unlockStageId 必须返回 null。',
        '3. 仅输出一个严格合法的 JSON 对象：{"unlockStageId": "阶段id或null", "reason": "一句话说明命中的已发生剧情依据（未解锁留空）"}'
    ].join('\n');
    const stageLines = (Array.isArray(lockedStages) ? lockedStages : []).map(st =>
        `- id=${JSON.stringify(st.id)} | 序号=${st.order} | 阶段名=${st.label}${st.trigger ? ` | 条件=${st.trigger}` : ''}`
    ).join('\n');
    const user = [
        `目标角色：${npcName}`,
        `当前所处阶段：${currentStageLabel || '初始阶段'}`,
        `\n【尚未解锁的候选阶段】：\n${stageLines}`,
        storyFactsSummary ? `\n【该角色已实际发生的关键剧情事实】：\n${String(storyFactsSummary).slice(0, 2200)}` : '',
        relationSummary ? `\n【当前人物关系】：\n${String(relationSummary).slice(0, 800)}` : ''
    ].filter(Boolean).join('\n');
    return [
        { role: 'system', content: sys },
        { role: 'user', content: user }
    ];
}

export function parseLoreStageEvalResponse(rawText, lockedStages = []) {
    const parsed = extractBestJsonObject(rawText, obj => Object.hasOwn(obj, 'unlockStageId'));
    if (!parsed || typeof parsed !== 'object') return null;
    const rawId = typeof parsed.unlockStageId === 'string' ? parsed.unlockStageId.trim() : '';
    const reason = typeof parsed.reason === 'string' ? parsed.reason.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    if (!rawId || rawId.toLowerCase() === 'null' || rawId.toLowerCase() === 'none') {
        return { unlockStageId: null, reason };
    }
    const valid = (Array.isArray(lockedStages) ? lockedStages : []).find(s => s && (s.id === rawId || s.label === rawId));
    return { unlockStageId: valid ? valid.id : null, reason };
}

export function buildLoreStageExtractMessages(npcName, stageLabel, stageRawText, currentProfileText = '', encounterText = '') {
    const sys = [
        '你是角色分阶段世界书设定提取器。角色现已进入指定阶段，请仅从「该阶段世界书正文」中提取该阶段**新增或发生变化**的档案字段与关系，保留简明客观表述。',
        '规则：',
        '1. 只提取该阶段正文明确提到的变化项（未提及的字段留空字符串 ""），不要重复编造未写出的信息，也不要生成 abilities/aliases。',
        '2. 外貌变化只摘录本阶段新增的装扮/形象特征；若本阶段明确启用或变更非普通「我」的特色自称（如本座/在下/妾身/老夫/本王/朕，普通「我」留空）填 selfTitle；对目标的特定称呼（1~16字，可选）填 relations[].addressAs；内在底细/秘密放 privateTraits，公开性格/表现放 publicTraits。',
        '3. 仅输出严格合法 JSON：{"identity":"","role":"","affiliation":"","selfTitle":"","appearance":"","status":"","publicTraits":"","privateTraits":"","relations":[{"target":"","kind":"","stance":"","polarity":"","trust":"","addressAs":"","note":""}]}'
    ].join('\n');
    const user = [
        `目标角色：${npcName}`,
        `已解锁阶段：${stageLabel || '新阶段'}`,
        currentProfileText ? `\n【当前已有基础档案（供对照，无需重复未变化项）】：\n${String(currentProfileText).slice(0, 800)}` : '',
        encounterText ? `\n【当前触发楼层剧情语境】：\n${String(encounterText).slice(0, 700)}` : '',
        `\n【该阶段世界书设定正文】：\n${String(stageRawText || '').slice(0, 1800)}`
    ].filter(Boolean).join('\n');
    return [
        { role: 'system', content: sys },
        { role: 'user', content: user }
    ];
}

export function parseLoreStageExtractResponse(rawText, npcName = '', { userName = '', charName = '' } = {}) {
    const parsed = parseLoreProfileResponse(rawText, npcName, { userName, charName, skipStageGateFilter: true });
    if (!parsed) return null;
    // Stage unlocks never inject new abilities or aliases automatically.
    parsed.abilities = [];
    parsed.aliases = [];
    return parsed;
}

/**
 * 构造双轨后台静默建图消息（零侵入主模型，产出与 <ta_graph_delta> 同构的标准 JSON）。
 */
export function buildSilentTurnExtractionMessages({
    floor = 0,
    userText = '',
    assistantText = '',
    sentenceIndex = null,
    rosterHints = '',
    knownNpcs = [],
    excludedNpcs = [],
    storyTimeHint = '',
    presetCalendar = false,
    cardTitle = '',
    personaName = '',
    allowBeliefs = true,
    storyScopeDesc = '',
    customSystemRules = ''
} = {}) {
    const defaultSys = [
        '你是多角色知情边界图谱抽取器（Epistemic GraphRAG）。请阅读本轮「玩家输入」与「助手剧情正文」，仅提取影响后续剧情的关键原子事件、精确知情权限边以及角色固有属性变化。',
        '若正文已按 [S1] [S2] ... 分句编号，请优先用 "quoteIds":[1]（跨句代词指代可连标前句如 [1,2]）锚定原句，系统会自动无损回填原文；如手写 quote 请勿带 [S#] 前缀。',
        '铁律：',
        '1. 玩家发言中未说出口的心理活动、计划、动机、感受对其他角色 0% 可见，严禁授权给任何未获知的角色。',
        '2. 事件分类白名单与粒度红线：只记影响后续剧情的关键事件，每条 fact 须归入 6 类 category 之一——decision（决策/规矩/约定）、reveal（秘密/线索/隐藏物/旧账揭露）、transfer（物品/地点/权力易手）、state（伤势/身份/修为/处境实质变化）、relation（关系实质转折）、plot（其他关键剧情推进）。行动选项、状态面板、思考块、单纯路过/提及不算「发生」，塞不进这 6 类的调情/斗嘴/逐帧肢体描写一律略过，同一场连续互动合并为 1 条概要（常规每轮 0~2 条，无实质进展填 noNewFacts:true）。',
        '即使没有新增事实，仍按实填 present、单回合切场前较早同场者 earlierPresent（无切场省略）和直接听到上条玩家发言的 userPresent。在场不自动知情。分开记录可见迹象与隐情，转述记 sourceNpc 和实际听到的版本 distortedContent，重提约定不算兑现。',
        '3. 严禁把卡名/标题当作角色名；尽量复用已知角色名。若下文附带「已命中已知角色句号」提示，请据此核对在场者与仅对白提及者，新出场具名角色仍照常按原文真名提取。trackedNpcs 须列出本轮出场或被提及的重要具名/常驻角色（含主角，不含无名路人，不可留空数组屏蔽已授权角色）；aliases 仅填跨场景通用的真实化名/外号/公认小名（如 {"真名":["通用别名"]}），绝不填大叔/老板/先生等通用泛称，也严禁填单向互称/敬称/亲属称谓/爱称（如师兄/大人/主人/老公/笨蛋/X姑娘/阿X，单向称呼一律写入 relations[].addressAs）。',
        '4. 强制授权：只要 facts 非空，严禁把 grants 留空——每条在场事实须把全部在场当事人（主动方、被动方/主角与明确目击者）各自写一条 grant（切勿只写一人，也勿产出无人知晓的在场孤立事实）；npcId 须用剧情原文/中文真名（严禁留空或写成拼音/英文代号如 su_qing）。isSecret:true 仅限刻意隐瞒的秘密/暗藏，当场公开说出口或翻开展示给在场者的内容填 false。优先用 quoteIds 标明含获知者与依据的句号（跨句代词指代连标前句如 [1,2]），或用 quote 逐人照录含角色名的完整原句（主角正文可用「你」「我」或第三人称「他/她」），排除否定、假设、离场和听不见的情况。仅授权 ACTOR(亲历，明确电话/传音/书信等远程通讯参与可标 remote:true) / WITNESS(目击) / HEARSAY(听闻) / INFERRED(推断，附该角色已知线索的 basisFactIds) / RUMOR_FALSE(谣言)。听闻、推断、谣言须填本人版本 distortedContent（普通 ACTOR/WITNESS 勿填 distortedContent/sourceNpc/noticedCue）。若事实标记 subtle:true 或 requiresAbilities 非空，直接目击的 grant 须填观察机会 noticedCue；替代旧状态时填 supersedesFactId。',
        '5. 首次明确或增量变化的身份、势力、职业职务、非普通「我」的特色自称(selfTitle，如本座/在下/妾身/老夫/本王/朕，普通「我」留空)、外貌穿戴、处境情绪、性格也要建档。profilePatches 按人附 quoteIds 或具名 quote 原句（主角可用「你」），字段值摘录原词，未知省略。无新增事实也可建档。逐人检查亲历、接收和明确目击，按同一事实分别给出 grants，不把在场当知情。伤势变化/痊愈、调职任免、物品易手/消耗与跨地离场去向同步写入事实的 state，回忆和假设不能改写现状（勿给角色私自编造 abilities）。',
        '6. 可选字段：若本轮出现明确的单向关系定位、主观态度变化或 A 对 B 的特定称呼，可填 relations:[{"from":"角色A","to":"目标B","kind":"据剧情自由概括2~10字关系，不限固定列表，可·复合","stance":"警戒/信任/敌视/口硬心软等","polarity":"intimate(爱慕亲密)|positive(信赖友善)|reverent(敬重感恩)|neutral(中立平淡)|ambivalent(爱恨纠葛)|estranged(冷淡疏离)|tense(戒备紧张)|fearful(畏惧受制)|hostile(敌对仇恨)","trust":"低/中/高","addressAs":"A对B的特定称呼(1~16字，可选)","note":"一句话心结或印象","evidenceIds":[1],"factId":"f1"}]。',
        '每条事实可附 importance（milestone 仅重大转折，其次 high、normal、low），focalEntities 和 secondaryEntities 数组填 entities 中的主次实体，互斥，不确定省略。仅用于检索，不授权、不置顶，勿与伏笔重要度混用。',
        '7. 只给实际出现或进展的伏笔在对应 facts 项内加 narrative:{"key":"同一线索沿用稳定名称","status":"open|progress|partial|resolved","importance":1}。重要度1至3。线索和真相分开，未证实的推测不能算揭晓。',
        '8. 明确成立或有变化的约定写 commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"沿用原编号，不明留空","content":"具体事由","knowers":["仅本次实际获知者"],"withNpcs":["约定对象"],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","quoteIds":[1],"quote":"含知情者和具体事项的完整原句","factId":"本轮来源事实编号"}]。已有约定勿重建，保留当事人和事由。改期或更改条件用 reschedule，向他人告知已有进展用 inform。提议未必成立，重提、计划、到期不算履约或失约。无获知依据时不登记。',
        ...(personaName ? [`主角「${personaName}」与其他角色完全一致：正文中的第一人称「我」、第二人称「你」或第三人称「他/她」（以及玩家输入中的「我」）均可指主角「${personaName}」，请统一用真名「${personaName}」记录 present、earlierPresent、trackedNpcs、grants、profilePatches、relations、commitments 与 aliases。主角身份、职业、伤势和重要物品变化同步写入 facts[].state 与 profilePatches，附 quoteIds/正文 quote，分清物主与持有人；relations 中主角态度可据上条用户原话或正文明确描写并附 evidenceIds/evidence 原句。`] : []),
        '略过纯景物、重复动作与无新进展的逐帧互动流水账。单纯离场只更新在场名单，未见、未闻、不知情只限制授权，不单列事实。持续公共变化的 facts[].content 照录正文完整原句。重要幕后事实可以没有知情人，逐人核对谁真的看到、听到或参与，禁止填旁白开关。',
        '逐场复核直到最后一句，检查物品易手、身份伤势、约定变更与结果、信息传递、关系变化和伏笔揭晓。转述只记当事人实际收到的版本。每条事实附 quoteIds 或 quote 原文，逐项核对编号。核对完确实无新增时填 noNewFacts:true、facts:[] 和 grants:[]。',
        characterRules({allowBeliefs}),
        '正反范例（校准提取粒度）：',
        '- [该记] [S1] 洛玉衡打开紫檀立柜，柜中竟放着萧既白半年前丢失的暖玉扳指。 -> 记 1 条 category:"reveal"、isSecret:false、quoteIds:[1]，同时为洛玉衡(ACTOR)与在场的萧既白(WITNESS)各写一条 grant(quoteIds:[1])。',
        '- [勿拆琐事] 连续数段亲吻、斗嘴、挑逗或重复肢体动作但无新约定/新秘密/物品或位置变化 -> 不逐句拆成多条事实；若整场仅促成一项结果（如决定改期或转场），合并为 1 条；无实质变化则 facts:[]、grants:[]、noNewFacts:true。',
        '9. 仅输出一个严格合法的 JSON 对象，不要代码块或额外说明：',
        '{"storyTime":"","location":"","present":[],"earlierPresent":[],"trackedNpcs":["本轮重要具名角色"],"userPresent":[],"facts":[{"id":"f1","category":"decision|reveal|transfer|state|relation|plot","content":"","quoteIds":[1],"quote":"正文原句","entities":[],"keywords":[],"isSecret":false,"subtle":false,"requiresAbilities":[],"supersedesFactId":null,"state":{"entity":"","field":"伤势|职务|穿戴|重要物品|持有人|去向","value":""}}],"grants":[{"npcId":"角色真名","factId":"f1","sourceType":"ACTOR","quoteIds":[1],"quote":"含角色名的本人获知原句"}],"aliases":{},"profilePatches":[{"npc":"角色真名","identity":"","affiliation":"","role":"","selfTitle":"","appearance":"","status":"","publicTraits":"","privateTraits":"","quoteIds":[1],"quote":"具名原句"}],"relations":[{"from":"角色A","to":"目标B","kind":"据剧情自由概括(可·复合)","stance":"","polarity":"intimate|positive|reverent|neutral|ambivalent|estranged|tense|fearful|hostile","trust":"","addressAs":"","note":"","evidenceIds":[1],"factId":"f1"}],"commitments":[]}'
    ].join('\n');
    const pName = personaName || '';
    const sys = typeof customSystemRules === 'string' && customSystemRules.trim()
        ? interpolatePromptTemplate(customSystemRules.trim(), { personaName: pName }).replace(pName ? /(?!)/ : /「\s*」/g, '')
        : defaultSys;

    const metaLines = [
        `当前楼层：第 ${floor} 楼`,
        presetCalendar ? 'storyTime 只照录本轮已经确立的现场时间，保留原历法。时间不明留空，回忆、计划不改变现场时间。' : '',
        storyTimeHint ? `剧情时间基准：${storyTimeHint}` : '',
        personaName ? '当前主角名（与其他角色同等参与建图与授权）：' + JSON.stringify(personaName) : '',
        cardTitle ? `当前卡标题（禁止当作角色名写入 present/grants）：${cardTitle}` : '',
        knownNpcs.length ? `已登记角色名（请优先复用）：${knownNpcs.slice(0, 24).join('、')}` : '',
        excludedNpcs.length ? `排除记录名单（勿建档/授权）：${excludedNpcs.slice(0, 30).join('、')}` : '',
        storyScopeDesc ? `正文提取范围：${storyScopeDesc}` : ''
    ].filter(Boolean).join('\n');

    const bodySection = sentenceIndex?.sentences?.length
        ? `\n【本轮助手正文（已按句编号，优先用 quoteIds 引用句号）】：\n${formatNumberedProse(sentenceIndex).slice(0, 5200)}`
        : `\n【本轮助手正文】：\n${String(assistantText).slice(0, 4200)}`;

    const user = [
        metaLines,
        rosterHints ? `\n${rosterHints}` : '',
        userText ? `\n【本轮玩家输入】：\n${String(userText).slice(0, 1400)}` : '',
        bodySection
    ].filter(Boolean).join('\n');

    return [
        { role: 'system', content: sys },
        { role: 'user', content: user }
    ];
}

export function parseSilentTurnDeltaResponse(rawText, { targeted = false } = {}) {
    const hasDeltaShape = (parsed) => (targeted && Array.isArray(parsed.grants) && parsed.grants.length > 0)
        || (Array.isArray(parsed.facts) && parsed.facts.length > 0)
        || (Array.isArray(parsed.present) && parsed.present.length > 0)
        || (Array.isArray(parsed.participants) && parsed.participants.length > 0)
        || (Array.isArray(parsed.profilePatches) && parsed.profilePatches.length > 0)
        || (Array.isArray(parsed.relations) && parsed.relations.length > 0)
        || (Array.isArray(parsed.commitments) && parsed.commitments.length > 0)
        || (Array.isArray(parsed.facts) && !parsed.facts.length && Array.isArray(parsed.grants) && !parsed.grants.length);
    const parsed = extractBestJsonObject(rawText, hasDeltaShape);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (targeted && Array.isArray(parsed.grants) && parsed.grants.length && parsed.facts === undefined) parsed.facts = [];
    if (!hasDeltaShape(parsed)) return null;
    return parsed;
}
