// One story extraction policy for realtime, recall, review and backfill.
import { normalizeStoryTime } from './graph_primitives.js';
import { restoreTransAmLabels, normalizeTransAmTagsAndNotes, GRAPH_OPEN_RE, GRAPH_BLOCKS_RE,
    normalizeGraphMarkup } from './transam_bridge.js';
import { sourceHash, rowData, missingFoldedOriginal } from './floor_source.js';

export const NARRATIVE_STRIP_RE = /<(ta_graph_delta|graph_op|ta_npc_inner|tw_npc_inner|ta_inner|ta_plan|ta_resolve|ta_parallel|tw_parallel|ta_pw|tw_pw|thinking|think|thought)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
export const QUERY_NOISE_TAG_RE = /<(ta_graph_delta|graph_op|ta_npc_inner|tw_npc_inner|ta_inner|ta_plan|ta_resolve|ta_parallel|tw_parallel|ta_pw|tw_pw|thinking|think|thought|ta_status|ta_choices|ta_hub|ta_record|UpdateVariable|JSONPatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|\[第\d+楼历史隔离：[^\]]*\]|【本角色未注意到该段细节】|【未察觉细节】/gi;

export const DEFAULT_BACKFILL_STORY_FILTER = Object.freeze({
    includeTags: '',
    includeRegex: '',
    excludeTags: '',
    excludeRegex: '',
});

export const DEFAULT_ASSISTANT_NOISE_TAGS = Object.freeze([
    'ta_graph_delta', 'graph_op', 'thinking', 'think', 'thought', 'cot',
    'Chain_of_Thought', 'Storyboard_Blueprint', 'scene_card', 'scene_note', 'ta_resolve',
    'ta_plan', 'ta_status', 'ta_hub', 'ta_record', 'ta_user_record', 'ta_choices', 'ta_npc_inner', 'ta_inner', 'ta_noise_pad', 'ta_source',
    'ta_parallel', 'ta_pw',
    'tw_plan', 'tw_status', 'tw_hub', 'tw_record', 'tw_user_record', 'tw_choices', 'tw_npc_inner', 'tw_inner', 'tw_noise_pad', 'tw_source',
    'tw_parallel', 'tw_pw',
    'ta_dice_settled', 'tw_dice_settled', 'ta_roll_pool', 'tw_roll_pool',
    'ta_mind', 'tw_mind', 'tw_graph_delta', 'tw_resolve', 'OOC', 'ta_ooc', 'tw_ooc',
    'UpdateVariable', 'JSONPatch', 'VariableUpdate', 'style', 'script',
]);

// 按正文过滤规则读取最后一个有效场景时间，忽略计划、翻译原文、摘要和增量示例。
export function readTransAmCalendar(rawText, suggested = '') {
    const prose = assistantSource(rawText);
    let time = '';
    for (const match of prose.matchAll(/<((?:ta|tw)_time)\b[^>]*>\s*([^<>\r\n]+?)\s*<\/\1\s*>/gi)) {
        time = normalizeStoryTime(match[2], true) || time;
    }
    // 时间线模块关闭或只剩摘要时，接受来源中实际存在的时间，拒绝模型自填的日期。
    const label = normalizeStoryTime(suggested, true);
    return time || (label && prose.includes(label) ? label : '');
}

// Preserve a tagged ordinal as a local anchor for relative promises only.
// A preset's global calendar must never be replaced with a model placeholder.
export function commitmentAnchor(raw) {
    const matches=[...assistantSource(raw).matchAll(/<((?:ta|tw)_time)\b[^>]*>\s*(第\s*[〇零一二两三四五六七八九十百\d]+\s*[天日](?:[·\s][^<>\n]{1,24})?)\s*<\/\1\s*>/giu)];
    return matches.length===1 ? matches[0][2].trim() : '';
}

const VALID_TAG_NAME_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_:.-]*$/u;
const ALLOWED_REGEX_FLAGS_RE = /^[gimsu]*$/;

export function escapeRegExpLiteral(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeRuleField(value, joiner) {
    if (Array.isArray(value)) {
        return value.map(v => String(v ?? '').trim()).filter(Boolean).join(joiner);
    }
    return typeof value === 'string' ? value : '';
}

export function normalizeBackfillStoryFilter(raw = null) {
    if (!raw || typeof raw !== 'object') {
        return { ...DEFAULT_BACKFILL_STORY_FILTER };
    }
    return {
        includeTags: normalizeRuleField(raw.includeTags, ', '),
        includeRegex: normalizeRuleField(raw.includeRegex, '\n'),
        excludeTags: normalizeRuleField(raw.excludeTags, ', '),
        excludeRegex: normalizeRuleField(raw.excludeRegex, '\n'),
    };
}

function extractSmartTagName(rawToken) {
    const token = String(rawToken || '').trim();
    if (!token) return '';

    // 兼容用户直接粘贴完整标签对或单个标签：<story></story>、<story>...</story>、<story>、[story][/story]、【正文】【/正文】
    const anglePair = token.match(/^<\s*([^<>\/\s]+)(?:\s+[^<>]*)?\s*>[^<>]*<\s*\/\s*([^<>\/\s]+)\s*>$/);
    if (anglePair && anglePair[1].toLowerCase() === anglePair[2].toLowerCase()) {
        return anglePair[1].trim();
    }
    const angleSingle = token.match(/^<\s*\/?\s*([^<>]+?)\s*\/?>$/);
    if (angleSingle) {
        return angleSingle[1].trim();
    }

    const squarePair = token.match(/^\[\s*([^\[\]\/\s]+)\s*\][^\[\]]*\[\s*\/\s*([^\[\]\/\s]+)\s*\]$/);
    if (squarePair && squarePair[1].toLowerCase() === squarePair[2].toLowerCase()) {
        return squarePair[1].trim();
    }
    const squareSingle = token.match(/^\[\s*\/?\s*([^\[\]]+?)\s*\/?\]$/);
    if (squareSingle) {
        return squareSingle[1].trim();
    }

    const cnPair = token.match(/^【\s*([^【】\/\s]+)\s*】[^【】]*【\s*\/\s*([^【】\/\s]+)\s*】$/);
    if (cnPair && cnPair[1].toLowerCase() === cnPair[2].toLowerCase()) {
        return cnPair[1].trim();
    }
    const cnSingle = token.match(/^【\s*\/?\s*([^【】]+?)\s*\/?】$/);
    if (cnSingle) {
        return cnSingle[1].trim();
    }

    return token;
}

function parseTagRuleList(rawText, fieldLabel, errors) {
    const text = String(rawText || '').trim();
    if (!text) return [];
    const tokens = text.split(/[,，、;；\r\n]+/).map(t => t.trim()).filter(Boolean);
    const result = [];
    const seen = new Set();
    for (const rawToken of tokens) {
        const name = extractSmartTagName(rawToken);
        if (!name || !VALID_TAG_NAME_RE.test(name)) {
            errors.push(`${fieldLabel}格式无效：「${rawToken}」，请填写标签名并用逗号或换行分隔（如 story, 正文，会自动匹配对应标签对）`);
            continue;
        }
        const key = name.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            result.push(name);
        }
    }
    return result;
}

function parseRegexRuleList(rawText, fieldLabel, errors) {
    const lines = String(rawText || '').split(/\r?\n/);
    const result = [];
    for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx].trim();
        if (!line) continue;
        const lineNo = idx + 1;
        let body = line;
        let flags = 'g';
        if (line.startsWith('/')) {
            const lastSlash = line.lastIndexOf('/');
            if (lastSlash <= 0) {
                errors.push(`${fieldLabel}第 ${lineNo} 行正则格式无效：「${line}」（以 / 开头时请成对闭合，如 /模式/gi）`);
                continue;
            }
            body = line.slice(1, lastSlash);
            const rawFlags = line.slice(lastSlash + 1);
            if (!body) {
                errors.push(`${fieldLabel}第 ${lineNo} 行正则内容不能为空`);
                continue;
            }
            if (!ALLOWED_REGEX_FLAGS_RE.test(rawFlags)) {
                errors.push(`${fieldLabel}第 ${lineNo} 行正则标志无效：「${rawFlags}」（仅支持 g/i/m/s/u）`);
                continue;
            }
            const uniqueFlags = new Set(rawFlags.split(''));
            if (uniqueFlags.size !== rawFlags.length) {
                errors.push(`${fieldLabel}第 ${lineNo} 行正则标志存在重复：「${rawFlags}」`);
                continue;
            }
            uniqueFlags.add('g');
            flags = [...uniqueFlags].sort().join('');
        }
        try {
            const regex = new RegExp(body, flags);
            result.push({ raw: line, source: regex.source, flags, regex });
        } catch (err) {
            errors.push(`${fieldLabel}第 ${lineNo} 行正则语法错误（${line}）：${err?.message || String(err)}`);
        }
    }
    return result;
}

function storyTagName(name) {
    return /^tw/i.test(name) ? restoreTransAmLabels('<' + name + '>').slice(1,-1) : name;
}

// Match legacy literal XML tags against the same normalized prose. Keep
// stored patterns, named groups, flags and the original receipt signature.
function storyRegex(rule) {
    const source = rule.source.replace(/(?<!\(\?)<(\\?\/)?(tw(?:[a-z0-9]{2,4})?_[a-z_]+)(?=[\s/>]|\\[bs])/gi,
        (_, slash, name) => '<' + (slash || '') + storyTagName(name));
    return new RegExp(source, rule.flags);
}

export function compileBackfillStoryFilter(rawFilter = null) {
    if (rawFilter && typeof rawFilter === 'object' && rawFilter.__compiledBackfillStoryFilter === true) {
        return rawFilter;
    }
    const normalized = normalizeBackfillStoryFilter(rawFilter);
    const errors = [];
    const includeTags = parseTagRuleList(normalized.includeTags, '正文标签', errors);
    const includeRegexes = parseRegexRuleList(normalized.includeRegex, '提取正则', errors);
    const excludeTags = parseTagRuleList(normalized.excludeTags, '排除标签', errors);
    const excludeRegexes = parseRegexRuleList(normalized.excludeRegex, '删除正则', errors);

    const aliases = tags => [...new Set([...tags, ...tags.map(storyTagName)])];
    const hasInclude = includeTags.length > 0 || includeRegexes.length > 0;
    const hasExclude = excludeTags.length > 0 || excludeRegexes.length > 0;
    const configured = hasInclude || hasExclude || errors.length > 0;
    const valid = errors.length === 0;
    const signature = !valid
        ? 'invalid'
        : (!configured
            ? 'default'
            : 'v1:' + sourceHash(JSON.stringify([
                includeTags.map(t => t.toLowerCase()),
                includeRegexes.map(r => [r.source, r.flags]),
                excludeTags.map(t => t.toLowerCase()),
                excludeRegexes.map(r => [r.source, r.flags]),
            ])).toString(16));

    return {
        __compiledBackfillStoryFilter: true,
        valid,
        errors,
        configured,
        hasInclude,
        hasExclude,
        includeTags: aliases(includeTags),
        includeRegexes,
        excludeTags: aliases(excludeTags),
        excludeRegexes,
        signature,
        normalized,
    };
}

/**
 * Resolve one chat row into the text used to build the next-turn retrieval query.
 * Assistant rows reuse the configured story-body filter (the same rules as
 * backfill, floor preview and live graph building). Player rows always remain
 * verbatim, even when they contain tag-like text of their own.
 */
export function extractQueryFloorText(message, filterOrCompiled = null, floorIndex = null) {
    const base = {
        text: '',
        role: null,
        status: 'missing_message',
        preserved: false,
        filterSignature: 'default',
    };
    if (!message || typeof message !== 'object') return base;

    const { role, text } = rowData(message);
    const raw = typeof text === 'string' ? text : '';
    const compiled = compileBackfillStoryFilter(filterOrCompiled);

    if (role !== 'assistant') {
        const cleaned = role === 'user'
            ? raw.trim()
            : restoreTransAmLabels(raw).replace(QUERY_NOISE_TAG_RE, '').trim();
        return {
            text: cleaned,
            role,
            status: role === 'user' ? 'user_preserved' : 'preserved',
            preserved: true,
            filterSignature: compiled.signature,
        };
    }

    const legacy = () => ({
        text: extractAssistantStoryText(raw, null, floorIndex).text.trim(),
        role,
        status: 'legacy',
        preserved: false,
        filterSignature: compiled.signature,
        errors: [],
    });

    // A broken custom rule must never break normal generation; fail open to the
    // legacy query text and leave the panel/preview to report the exact error.
    if (!compiled.valid) {
        return {
            ...legacy(),
            status: 'invalid_rule_fallback',
            errors: Array.isArray(compiled.errors) ? compiled.errors : [],
        };
    }

    if (floorIndex === 0 && missingFoldedOriginal(message)) {
        return { ...base, role, status: 'compact_only', filterSignature: compiled.signature };
    }
    const extracted = extractAssistantStoryText(raw, compiled, floorIndex);
    if (!extracted.ok) {
        return {
            ...legacy(),
            status: 'invalid_rule_fallback',
            errors: Array.isArray(extracted.errors) ? extracted.errors : [],
        };
    }
    return {
        text: extracted.text.replace(QUERY_NOISE_TAG_RE, '').trim(),
        role,
        status: extracted.status,
        preserved: false,
        filterSignature: extracted.filterSignature,
        errors: [],
    };
}

/**
 * Describe the configured assistant story-body range in the same English as
 * the model-facing build rules. Used by the live graph-build instruction, the
 * reusable "copy rules" action and regression tests.
 */
export function describeAssistantStoryBody(filterOrCompiled = null) {
    const compiled = compileBackfillStoryFilter(filterOrCompiled);
    const evidenceRules = [
        'Only events explicitly narrated as actually happening inside that story body are evidence for facts and grants.',
        'Choice or option menus, suggested actions, plans, intentions, hypotheticals, dreams, rumors, summaries, status panels, records, inner thoughts, scripts, and mere mentions of a person/place/object are context only; none of them proves that something happened.',
        'If the body only offers "go to the hospital" as an option, or mentions the dock or station in passing, nobody actually went there; do not create a visit/arrival fact or grant anyone sight of it.',
        'Keep the original single-pass contract: emit exactly one <ta_graph_delta> block in the same reply and do not request or perform a separate extraction call.',
    ];

    if (!compiled.valid) {
        return [
            'STORY BODY RANGE: the custom assistant story-body filter is INVALID (' + (compiled.errors[0] || 'unknown rule error') + ').',
            'For this turn, fall back to the default assistant narrative (all assistant text after built-in non-story blocks are removed).',
            ...evidenceRules,
        ].join('\n');
    }

    if (!compiled.configured) {
        return [
            'STORY BODY RANGE: default (no custom filter configured). The evidence range is the assistant narrative with built-in non-story blocks removed (graph delta, graph ops, thinking, plans, status, hub/records, choices, inner thoughts, scripts and similar metadata).',
            ...evidenceRules,
        ].join('\n');
    }

    const includeTags = compiled.includeTags.length ? compiled.includeTags.join(', ') : '(none)';
    const excludeTags = compiled.excludeTags.length ? compiled.excludeTags.join(', ') : '(none)';
    const includeRegex = compiled.includeRegexes.length
        ? compiled.includeRegexes.map(rule => `/${rule.source}/${rule.flags}`).join(' ; ')
        : '(none)';
    const excludeRegex = compiled.excludeRegexes.length
        ? compiled.excludeRegexes.map(rule => `/${rule.source}/${rule.flags}`).join(' ; ')
        : '(none)';
    return [
        'STORY BODY RANGE (configured; rules signature: ' + compiled.signature + '):',
        '- include tags: ' + includeTags,
        '- include regex: ' + includeRegex,
        '- exclude tags: ' + excludeTags,
        '- exclude regex: ' + excludeRegex,
        'The model-facing prose may contain more text, but only the configured assistant story body is the evidence range for this turn.',
        ...evidenceRules,
    ].join('\n');
}

function findBracketPairMatches(text, alt, openChar, closeChar, existingMatches, includeUnclosed) {
    const tokenRe = new RegExp(`${escapeRegExpLiteral(openChar)}\\s*(\\/)?(${alt})\\s*${escapeRegExpLiteral(closeChar)}`, 'gi');
    const found = [];
    let active = null;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
        const isClosing = Boolean(m[1]);
        const tag = m[2];
        const tagLower = tag.toLowerCase();
        const start = m.index;
        const end = tokenRe.lastIndex;

        if (!active) {
            if (isClosing) continue;
            active = { tag, tagLower, openStart: start, innerStart: end, depth: 1 };
        } else if (tagLower === active.tagLower) {
            if (isClosing) {
                active.depth--;
                if (active.depth === 0) {
                    const overlaps = existingMatches.some(ex => !(end <= ex.start || active.openStart >= ex.end));
                    if (!overlaps) {
                        found.push({
                            start: active.openStart,
                            end,
                            inner: text.slice(active.innerStart, start),
                            closed: true,
                            selfClosing: false,
                            tag: active.tag,
                        });
                    }
                    active = null;
                }
            } else {
                active.depth++;
            }
        }
    }
    if (active && includeUnclosed && !existingMatches.some(ex => ex.start <= active.openStart && active.openStart < ex.end)) {
        found.push({start:active.openStart, end:text.length, inner:text.slice(active.innerStart),
            closed:false, selfClosing:false, tag:active.tag});
    }
    return found;
}

function findTagMatches(text, tagNames, { includeUnclosed = false, excluding = false } = {}) {
    if (!text || !Array.isArray(tagNames) || !tagNames.length) return [];
    const sortedNames = [...new Set(tagNames.map(t => String(t || '').trim()).filter(Boolean))]
        .sort((a, b) => b.length - a.length);
    if (!sortedNames.length) return [];
    const alt = sortedNames.map(escapeRegExpLiteral).join('|');
    const tokenRe = new RegExp(`<(\\/)?(${alt})(?=[\\s>\\/]|$)([^<>]*)>`, 'gi');
    const matches = [];
    let active = null;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
        const isClosing = Boolean(m[1]);
        const tag = m[2];
        const tagLower = tag.toLowerCase();
        const attrs = m[3] || '';
        const isSelfClosing = !isClosing && /\/\s*$/.test(attrs);
        const start = m.index;
        const end = tokenRe.lastIndex;

        if (!active) {
            if (isClosing) continue;
            if (isSelfClosing) {
                matches.push({ start, end, inner: '', closed: true, selfClosing: true, tag });
                continue;
            }
            active = { tag, tagLower, openStart: start, innerStart: end, depth: 1 };
        } else if (tagLower === active.tagLower) {
            if (isClosing) {
                active.depth--;
                if (active.depth === 0) {
                    matches.push({
                        start: active.openStart,
                        end,
                        inner: text.slice(active.innerStart, start),
                        closed: true,
                        selfClosing: false,
                        tag: active.tag,
                    });
                    active = null;
                }
            } else if (!isSelfClosing) {
                active.depth++;
            }
        }
    }
    if (active && includeUnclosed) {
        matches.push({
            start: active.openStart,
            end: text.length,
            inner: text.slice(active.innerStart),
            closed: false,
            selfClosing: false,
            tag: active.tag,
        });
    }

    // For inclusion, read an overlapping span only once. For exclusion, take
    // the union so an inner XML tag cannot cancel its outer bracketed panel.
    if (text.includes('[')) {
        const sq = findBracketPairMatches(text, alt, '[', ']', excluding ? [] : matches, includeUnclosed);
        if (sq.length) matches.push(...sq);
    }
    if (text.includes('【')) {
        const cn = findBracketPairMatches(text, alt, '【', '】', excluding ? [] : matches, includeUnclosed);
        if (cn.length) matches.push(...cn);
    }
    if (matches.length > 1) {
        matches.sort((a, b) => a.start - b.start || a.end - b.end);
    }
    return matches;
}

export function stripTagBlocks(text, tagNames, { includeUnclosed = true } = {}) {
    if (!/[<\[【]/.test(text)) return text;
    const matches = findTagMatches(text, tagNames, { includeUnclosed, excluding:true });
    if (!matches.length) return text;
    let out = '';
    let cursor = 0;
    for (const m of matches) {
        if (m.start > cursor) out += text.slice(cursor, m.start);
        cursor = Math.max(cursor, m.end);
    }
    if (cursor < text.length) out += text.slice(cursor);
    return out;
}

function applyExcludeRegexes(text, excludeRegexes) {
    let out = text;
    for (const rule of excludeRegexes) {
        const re = storyRegex(rule);
        out = out.replace(re, '');
    }
    return out;
}

function withoutMarkupExamples(raw) {
    // A literal opening tag in a code example must not swallow the prose
    // following the example. Do not edit plain code or the stored message.
    return raw.replace(/```[\s\S]*?(?:```|$)|`[^`\r\n]*`/g, sample =>
        /(?:<|＜|&(?:amp;)*(?:lt|it|#0*60|#x0*3c);|\[|【)\/?(?:(?:ta|tw(?:[a-z0-9]{2,4})?)_\w+|graph_op|think(?:ing)?|thought|cot|ooc)\b/i.test(sample) ? '' : sample);
}

// Always remove private blocks before include tags or regex captures can
// detach an inner story tag from its enclosing panel. The balanced matcher
// also discards the tail of an unfinished panel, including on floor zero.
function cleanDelimiters(raw) {
    return normalizeTransAmTagsAndNotes(withoutMarkupExamples(String(raw ?? '')))
        .replace(/<<((?:\/)?ta_(?:plan|zh|time))>>/gi,'<$1>');
}

// Never remove an unfinished plan automatically. A human can inspect a
// separately bounded candidate. It is never input to generation or recall.
function unfinishedPlan(raw) {
    if (!/plan/i.test(raw)) return false;
    const text=cleanDelimiters(raw);
    return /<ta_plan\b[^<>]*>/i.test(text) && !/<\/ta_plan\s*>/i.test(text);
}

export function candidateBody(raw,compiled,floor) {
    const text=cleanDelimiters(raw);
    if (!/^\s*<ta_plan\s*>/i.test(text) || /(?:<!--|```|<ta_(?:inner|npc_inner|user_record|mind)\b|<(?:think|thinking|private)\b)/i.test(text)) return '';
    const tags=[...text.matchAll(/<\/?ta_(?:zh|plan)\b[^<>]*>/gi)];
    if (tags.length!==3 || !/^<ta_zh\s*>$/i.test(tags[1][0]) || !/^<\/ta_zh\s*>$/i.test(tags[2][0])) return '';
    const prefix=text.slice(tags[0].index+tags[0][0].length,tags[1].index);
    if (/[<>]|标签示例|样例|示范|范文|草稿|example/i.test(prefix)) return '';
    const block=text.slice(tags[1].index,tags[2].index+tags[2][0].length);
    if (!/^<ta_zh\s*>\s*<ta_time>[^<>\r\n]{2,64}<\/ta_time>/i.test(block) ||
        /<ta_(?:record|graph_delta|hub|choices|plan)\b/i.test(block)) return '';
    const parsed=extractAssistantStoryText(block,compiled,floor);
    return parsed.ok && parsed.text && hasStoryText(parsed.text) ? parsed.text.trim() : '';
}

function assistantSource(rawText, excludeTags = []) {
    const raw=String(rawText ?? '');
    const text = cleanDelimiters(GRAPH_OPEN_RE.test(raw) ? withoutMarkupExamples(raw).replace(GRAPH_BLOCKS_RE,'') : raw)
        // TRANS-AM uses [THINK] as a heading, not an opening [think] tag.
        // Only drop that heading inside a plan. Its outer block is still
        // excluded, including all remaining text if the closing tag is lost.
        .replace(/(<(?:ta|tw)_plan>\s*)\[think\]/gi, '$1')
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
        .replace(/(^|<(?:ta|tw)_zh\b[^<>]*>)[ \t]*OOC[ \t]*[:：][^\r\n<]*/gim, '$1')
        .replace(/[(（【\[]\s*OOC\s*[:：][^()（）【】\[\]\r\n<>]*[)）】\]]/gi, '');
    const tags = excludeTags.length ? [...DEFAULT_ASSISTANT_NOISE_TAGS, ...excludeTags] : DEFAULT_ASSISTANT_NOISE_TAGS;
    return stripTagBlocks(text, tags);
}

// Never execute graph examples in a plan, a comment or a private panel.
// Hide the JSON while classifying the enclosing tags, then keep each original
// block verbatim (including fenced JSON and tags quoted inside JSON strings).
export function visibleGraphMarkup(raw, filter) {
    const compiled = compileBackfillStoryFilter(filter);
    if (!compiled.valid) return '';
    const text = normalizeGraphMarkup(withoutMarkupExamples(raw));
    const blocks = GRAPH_BLOCKS_RE;
    let marker = '\u0000';
    while (text.includes(marker)) marker += marker;
    const token = (_, offset) => marker + offset + marker;
    const visible = assistantSource(text.replace(blocks, token), compiled.excludeTags);
    const positions = new Set([...visible.matchAll(new RegExp(marker + '(\\d+)' + marker, 'g'))].map(m => Number(m[1])));
    return text.replace(blocks, (block, offset) => positions.has(offset) ? block : '');
}

function hasStoryText(text) {
    const plain = text.replace(/<((?:ta|tw)_time)\b[^<>]*>[^<>]*<\/\1\s*>/gi, '')
        .replace(/<\/?[\p{L}_][^<>]*>/gu, '').trim();
    // Only skip a standalone stock refusal. A character declining an offer,
    // a quoted apology, or a refusal followed by narration is still prose.
    return Boolean(plain) && !/^(?:很?抱歉[，, ]*我(?:无法|不能)(?:满足|协助|处理|完成)(?:这个|该|你的|您的)(?:请求|要求)|(?:I(?:'m| am) )?sorry,?\s*(?:but )?I (?:cannot|can't) (?:assist with|fulfill|comply with) (?:this|that|your) request)[。.!！]?$/i.test(plain);
}

function extractWithExclusions(input, compiled, opening = false) {
    let cleaned = input;
    if (compiled.excludeRegexes.length) {
        cleaned = applyExcludeRegexes(cleaned, compiled.excludeRegexes);
    }
    const trimmed = cleaned.trim();
    if (!hasStoryText(trimmed)) {
        return {
            ok: true,
            text: '',
            status: 'excluded_empty',
            reason: '应用排除规则后正文为空，本楼将跳过',
            segmentCount: 0,
            matchedInclude: false,
            filterSignature: compiled.signature,
        };
    }
    return {
        ok: true,
        text: trimmed,
        status: opening ? 'opening' : 'excluded',
        reason: opening
            ? '开局楼无需命中正文包含规则，已按内置及自定义排除规则清理'
            : '已应用排除规则（未配置正文包含规则，保留其余文本）',
        segmentCount: 1,
        matchedInclude: false,
        filterSignature: compiled.signature,
    };
}

export function extractAssistantStoryText(rawText, filterOrCompiled = null, floorIndex = null) {
    const compiled = compileBackfillStoryFilter(filterOrCompiled);
    if (!compiled.valid) {
        return {
            ok: false,
            error: compiled.errors[0],
            errors: compiled.errors,
            text: '',
            status: 'invalid_rule',
            reason: compiled.errors[0],
            segmentCount: 0,
            matchedInclude: false,
            filterSignature: compiled.signature,
        };
    }

    const input = assistantSource(rawText, compiled.excludeTags);

    if (!hasStoryText(input) && unfinishedPlan(rawText)) {
        return {ok:true,text:'',status:'unclosed_plan',reason:'计划块缺少 </ta_plan>，已隔离未闭合内容。请核对原楼后重新提取。',
            segmentCount:0,matchedInclude:false,filterSignature:compiled.signature};
    }
    if (!compiled.configured) {
        if (!hasStoryText(input)) {
            return {
                ok: true,
                text: '',
                status: 'empty_after_default_strip',
                reason: '去除内置非正文标签后内容为空，本楼将跳过',
                segmentCount: 0,
                matchedInclude: false,
                filterSignature: compiled.signature,
            };
        }
        return {
            ok: true,
            text: input,
            status: 'legacy',
            reason: '未配置自定义正文规则，沿用默认正文处理',
            segmentCount: 1,
            matchedInclude: false,
            filterSignature: compiled.signature,
        };
    }

    if (!compiled.hasInclude) return extractWithExclusions(input, compiled);

    const spans = [];
    if (compiled.includeTags.length) {
        for (const m of findTagMatches(input, compiled.includeTags, { includeUnclosed: true })) {
            if (!m.selfClosing) {
                spans.push({ start: m.start, end: m.end, text: m.inner });
            }
        }
    }
    for (const rule of compiled.includeRegexes) {
        const re = storyRegex(rule);
        let m;
        while ((m = re.exec(input)) !== null) {
            if (m[0].length === 0) {
                if (re.lastIndex >= input.length) break;
                // A Unicode regex can move an index inside a surrogate pair
                // back to its start. Advance by one complete code point.
                re.lastIndex += re.unicode && input.codePointAt(re.lastIndex) > 0xffff ? 2 : 1;
                continue;
            }
            let extracted = m[0];
            if (m.length > 1) {
                const captures = m.slice(1).filter(g => typeof g === 'string');
                if (captures.length > 0) extracted = captures.join('');
            }
            spans.push({ start: m.index, end: m.index + m[0].length, text: extracted });
        }
    }

    if (!spans.length) {
        // 角色卡开场白通常没有预设正文标签。只放宽未命中，不能绕过命中后为空或被排除的限制。
        if (floorIndex === 0) return extractWithExclusions(input, compiled, true);
        return {
            ok: true,
            text: '',
            status: 'include_miss',
            reason: '未命中正文包含规则，本楼将跳过',
            segmentCount: 0,
            matchedInclude: false,
            filterSignature: compiled.signature,
        };
    }

    spans.sort((a, b) => (a.start - b.start) || ((b.end - b.start) - (a.end - a.start)));
    const ordered = [];
    let lastEnd = -1;
    for (const sp of spans) {
        if (sp.start < lastEnd) continue;
        ordered.push(sp);
        lastEnd = sp.end;
    }

    const keptSegments = [];
    for (const sp of ordered) {
        let seg = sp.text;
        if (compiled.excludeRegexes.length) {
            seg = applyExcludeRegexes(seg, compiled.excludeRegexes);
        }
        seg = seg.trim();
        if (hasStoryText(seg)) keptSegments.push(seg);
    }

    if (!keptSegments.length) {
        const wasRawEmpty = ordered.every(sp => !String(sp.text || '').trim());
        return {
            ok: true,
            text: '',
            status: wasRawEmpty ? 'include_empty' : 'excluded_empty',
            reason: wasRawEmpty
                ? '命中正文包含规则但提取内容为空，本楼将跳过'
                : '命中正文包含规则，但应用排除规则后正文为空，本楼将跳过',
            segmentCount: 0,
            matchedInclude: true,
            filterSignature: compiled.signature,
        };
    }

    const joined = keptSegments.join('\n\n');
    return {
        ok: true,
        text: joined,
        status: 'matched',
        reason: keptSegments.length > 1
            ? `已按顺序提取并拼接 ${keptSegments.length} 段正文`
            : '已按规则提取 1 段正文',
        segmentCount: keptSegments.length,
        matchedInclude: true,
        filterSignature: compiled.signature,
    };
}
