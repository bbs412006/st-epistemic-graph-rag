// Require literal source evidence for grants, persona accounts and archive references.
import { includesQuote, findQuoteSpan } from './quote_match.js';
import { stripBenignHtml } from './text_norm.js';
import { floorStamp, hasManualHideMark, missingFoldedOriginal, rowData } from './floor_source.js';
import { extractAssistantStoryText, escapeRegExpLiteral, stripTagBlocks, DEFAULT_ASSISTANT_NOISE_TAGS } from './story_filter.js';
import { npcGrantVerifier as verifyNpcEvidence } from './npc_evidence.js';

// Source offsets and lengths count the displayed speaker prefix once per
// floor. Never turn the tail of a denial, quote or condition into new proof.
// Only the selected, filtered assistant body may provide role information.
export function rawPartProse(source, row, full) {
    if (!source || !row || row.is_user || row.is_system || source.book || source.refs?.length !== 1 ||
        hasManualHideMark(row) || missingFoldedOriginal(row) || rowData(row).role !== 'assistant' ||
        (source.refs[0][1] && source.refs[0][1] !== floorStamp(row)) ||
        !full || typeof source.text !== 'string' || (source.swipe != null && source.swipe !== (row.swipe_id ?? 0))) return '';
    const prefix = (row.name || 'assistant') + '：';
    const index = source.partIndex || 0;
    const part = !index && source.text.startsWith(prefix) ? source.text.slice(prefix.length) : source.text;
    if (!part) return '';
    const start = Math.max(0, index * 6000 - prefix.length);
    // Accept an unprefixed legacy source only when its position is unique.
    let offset = start;
    if (!full.startsWith(part, offset)) {
        offset = full.indexOf(part);
        if (offset < 0 || full.indexOf(part,offset+1) >= 0) return '';
    }
    return wholeRolePassage(full, offset, part.length);
}

export function wholeRolePassage(full, offset, length) {
    const part=full.slice(offset,offset+length);
    let prose = part;
    if (offset) {
        let cut = 0;
        // A quoted anecdote can span several complete sentences.
        for (const [open,close] of [['“','”'],['「','」'],['『','』'],['‘','’'],['"','"']]) {
            const inside = open===close ? (full.slice(0,offset).match(/"/g)?.length || 0)%2
                : full.lastIndexOf(open,offset-1) > full.lastIndexOf(close,offset-1);
            if (!inside) continue;
            const end = part.indexOf(close);
            if (end < 0) return '';
            cut = Math.max(cut,end+1);
        }
        if (!cut && !/[。！？!\n]/u.test(full[offset-1])) {
            const stop=part.search(/[。！？!\n]/u);
            if (stop < 0) return '';
            cut=stop+1;
        }
        prose=prose.slice(cut);
    }
    if (offset+part.length < full.length) {
        const stop=Math.max(...Array.from('。！？!?\n',c=>prose.lastIndexOf(c)));
        prose=prose.slice(0,stop+1);
    }
    return prose.replace(/<\/?[\p{L}_][^<>]*>/gu,'\n').trim();
}

function normalizeBackfillQuote(str) {
    return String(str || '')
        .replace(/\*\*|__|~~|\*|`/g, '')
        .replace(/[“”「」『』]/g, '"')
        .replace(/[‘’]/g, "'")
        .replace(/[，、]/g, ',')
        .replace(/。/g, '.')
        .replace(/：/g, ':')
        .replace(/；/g, ';')
        .replace(/！/g, '!')
        .replace(/？/g, '?')
        .replace(/（/g, '(')
        .replace(/）/g, ')')
        .replace(/[—–]/g, '-')
        .replace(/…/g, '...')
        .replace(/\s+/g, ' ')
        .trim();
}

const FUZZY_POLARITY_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不是|不会|不能|不可|不曾|不再|从未|决不|绝不|尚未|还未|否[认决]|否定|驳斥|拒绝|推翻|反对|假装|谎称|编造|怀疑|如果|假如|假设|要是|若是|梦见|想象|本以为|以为|听说|据说|传言|传闻|险些|差点|无|\b(?:not|never|didn't|did not|doesn't|does not|won't|will not|couldn't|could not|cannot|can't|without|denied|deny|refuse|refused|pretend\w*|imagined|dreamed|if)\b)/giu;

function polaritySignature(str) {
    const hits = String(str || '').match(FUZZY_POLARITY_RE) || [];
    return hits.map(m => m.toLowerCase());
}

export function quoteMatches(haystack, needle) {
    if (typeof haystack !== 'string' || typeof needle !== 'string' || !needle.trim()) return false;
    if (includesQuote(haystack, needle)) return true;
    const normHay = normalizeBackfillQuote(haystack);
    const normNeedle = normalizeBackfillQuote(needle);
    if (!normNeedle) return false;
    if (normHay.includes(normNeedle)) return true;
    const compactHay = normHay.replace(/\s+/g, '');
    const compactNeedle = normNeedle.replace(/\s+/g, '');
    if (compactNeedle.length < 3) return compactHay.includes(compactNeedle);
    const grams = new Set();
    for (let i = 0; i <= compactNeedle.length - 3; i++) grams.add(compactNeedle.slice(i, i + 3));
    if (!grams.size) return false;

    // Collect candidate hit anchors in compactHay so 3-grams must concentrate in
    // one local span and preserve negation/irrealis polarity (never turn
    // "交给了他" into "没有交给他" or vice versa).
    const anchors = [];
    const seenAnchor = new Set();
    for (const g of grams) {
        let pos = compactHay.indexOf(g);
        while (pos >= 0) {
            const bucket = pos >> 2;
            if (!seenAnchor.has(bucket)) {
                seenAnchor.add(bucket);
                anchors.push(pos);
            }
            pos = compactHay.indexOf(g, pos + 1);
            if (anchors.length >= 64) break;
        }
        if (anchors.length >= 64) break;
    }
    if (!anchors.length) return false;

    const winLen = Math.min(compactHay.length, compactNeedle.length + 12);
    const minHits = Math.ceil(grams.size * 0.70);
    const needleNeg = polaritySignature(compactNeedle);
    const evaluated = new Set();
    for (const pos of anchors) {
        const start = Math.max(0, Math.min(compactHay.length - winLen, pos - 6));
        const end = Math.min(compactHay.length, start + winLen);
        const key = `${start}:${end}`;
        if (evaluated.has(key)) continue;
        evaluated.add(key);
        const win = compactHay.slice(start, end);
        let hits = 0;
        for (const g of grams) {
            if (win.includes(g)) hits++;
        }
        if (hits < minHits) continue;
        // Narrow to the matched core inside this window before comparing polarity,
        // avoiding stray negation tokens from adjacent clauses outside the quote.
        let coreStart = win.length;
        let coreEnd = 0;
        for (const g of grams) {
            const idx = win.indexOf(g);
            if (idx >= 0) {
                if (idx < coreStart) coreStart = idx;
                if (idx + 3 > coreEnd) coreEnd = idx + 3;
            }
        }
        const core = coreEnd > coreStart ? win.slice(Math.max(0, coreStart - 3), Math.min(win.length, coreEnd + 3)) : win;
        const coreNeg = polaritySignature(core);
        if (coreNeg.length === needleNeg.length) return true;
    }
    return false;
}

// A multi-row receipt is committed at the end of the archive, but a verbatim
// passage can establish an earlier fact/learning time. Never use model-supplied
// floor numbers, hidden metadata, a fuzzy match or a repeated line as proof.
export function archiveEvidenceLocator(source, chat) {
    if (!source.book || source.refs.length < 2 || !chat) return () => undefined;
    const rows = [];
    for (const [floor, stamp] of source.refs) {
        const row = chat[floor];
        if (!row || floorStamp(row) !== stamp || missingFoldedOriginal(row)) return () => undefined;
        const { role, text } = rowData(row);
        rows.push([floor, role === 'assistant' ? extractAssistantStoryText(text).text : text]);
    }
    return passage => {
        const literal = passage?.trim();
        if (!literal || literal.length < 4) return undefined;
        let hit;
        for (const [floor, text] of rows) {
            if (!includesQuote(text, literal)) continue;
            if (hit !== undefined) return undefined;
            hit = floor;
        }
        return hit;
    };
}

// The host's display name is only a hint for extraction. The binding and the
// acquisition floor always come from the verified source, never the model.
export function sourcePersona(graph, source) {
    if (!graph?.npcs?.size || !source.refs?.length) return null;
    const ids = new Set(source.refs.map(([floor]) => graph.personaIdAtFloor?.(floor)));
    if (ids.size !== 1 || ids.has(null) || ids.has(undefined)) return null;
    const id = [...ids][0];
    const person = graph.npcs.get(id);
    if (!person) return null;
    const names = [person.name, ...(person.aliases || [])].filter(n => graph.resolvePersonaId(n, source.refs[0][0]) === id);
    // Prefer the original name in a historical passage after a rename.
    names.sort((a,b) => Number(source.text.includes(b)) - Number(source.text.includes(a)));
    return { id, name: names.shift() || person.name || id, aliases: names };
}

export function backfillPersonaHint(graph, batch) {
    const owners = batch.map(source => sourcePersona(graph, source)?.name || null);
    if (!owners.some(Boolean)) return '';
    return '\nProtagonist name by SOURCE index (null means unknown): ' + JSON.stringify(owners) + '. ' +
        'Treat the protagonist identically to every other character. 每条 SOURCE 单独核对主角的亲历和明确见闻。旁白中的“你”指本楼主角，授权 npcId 写数组对应真名，quote 保留原文“你”。不可把对话里的称呼当成主角在场。逐条核对参与者与 grants，勿只登记其他角色。\n';
}

// Require a shared subject matter beyond the observer and the reporting
// verbs. The actual account, not the source's hidden version, is what a
// listener or an inferring character can know.
function matchesPersonaFact(content, account, names, direct = false) {
    const clean = text => {
        for (const name of names) if (name) text = text.replaceAll(name, ' ');
        return text.toLowerCase().replace(/已经|一个|自己|亲眼|听见|看到|看见|发现|知道|告诉|据说|认为|推测|可能|原来|当时|\b(?:the|a|and|was|has|that|they|saw|you|heard)\b/giu, ' ');
    };
    const fact = clean(content), seen = clean(account), hits = new Set();
    for (const [word] of seen.matchAll(/[\p{L}\p{N}]{2,}/gu)) {
        if (word.length >= 3 && fact.includes(word)) return true;
        for (let i = 2; i <= word.length; i++) {
            const token = word.slice(i - 2, i);
            // A matching two-character name at the start of both clauses
            // does not establish the specific thing the person did.
            if (fact.trimStart().startsWith(token) && fact.trim().length > 2) continue;
            if (fact.includes(token)) hits.add(token);
        }
    }
    // Direct evidence exposes the full fact. Merely sharing the name of
    // an object (e.g. seeing an envelope vs seeing where it was hidden)
    // cannot establish a more detailed event.
    return direct ? hits.size >= 2 || (hits.size === 1 && fact.trim().length <= 3) : hits.size > 0;
}

const observed = /^(?:亲眼|亲耳|意外|当场|恰好|刚好|也|才|终于|亲自|清楚地?|仔细|无意中|从窗外)*(?:看到|看清|看见|瞧见|目击|目睹|望见|听见|听到|听清|发现|察觉|注意到|认出|感到|读到|读完|见到|见证|见|得知|目送|saw\b|see\b|heard\b|noticed\b|witnessed\b|read\b)/iu;
const acted = /^(?:亲手|亲自|终于|随即|直接|立刻|主动|立即|也|刚刚)*(?:把|将|打开|接|取|交|递|送|拿|放|拾|推|拉|握|翻|写|签|说|答|问|告诉|提醒|约|敲|转|点|提|来到|返回|进|抵达|到达|参加|离开|藏|收|给|救|带|同意|拒绝|走|做|关|用|解|看|买|拨|gave\b|took\b|opened\b|wrote\b|told\b|found\b|picked\b|put\b|closed\b)/iu;
const deduced = /^(?:据此|因此|由此|于是|便)*(?:从[^，。！？]{1,20})?(?:推断|推测|判断|猜测|猜到|怀疑|认为|以为|意识到|断定|inferred\b|deduced\b|suspected\b)/iu;

// A named promise recipient can witness the exchange without being the
// grammatical subject. Accept only the whole literal clause, not a clipped
// quotation from a report or a promise that hasn't reached the recipient.
function receivedPromise(names, action, prefix, remainder, fact) {
    if (!names.length || prefix.trim() || fact.content.trim().replace(/[。.]$/, '') !== action) return false;
    if (!remainder.startsWith(action) || !/^(?:$|[。.!！\n])/.test(remainder.slice(action.length))) return false;
    if (/[，,：:「」『』“”"]|转述|代为|据说|传闻|消息|短信|留言|写信|告诉|假设|自称|谎称|以为|提到|认为|表示|否认|不在|不曾|并非|未送达|梦中|回忆/u.test(action)) return false;
    const receiver = '(?:' + names.map(escapeRegExpLiteral).join('|') + ')';
    const direct = new RegExp('^([\\p{Script=Han}·]{2,6}?)(?:当面|亲口)?(?:' +
        '(?:答应|承诺)了?' + receiver + '|[向对]' + receiver + '(?:承诺|保证))', 'u');
    const match = direct.exec(action);
    if (!match || names.includes(match[1]) || /[说称传拟想若要会请问让叫听见看猜不替]|答应|承诺/u.test(match[1])) return false;
    // Reject a partial name (e.g. 林舟's brother) and possessive phrases.
    return /^(?:明[早晚天日晨夜]|今[天日夜晚]|后天|下[周月次]|届时|稍后|会|将|要|在|按时|一定|当晚|归还|交还|送还|把|带|[一二三四五六七八九十\d]+[月日号天点时])\S+/u.test(action.slice(match[0].length));
}

// Shared by realtime, silent and archival extraction. Check the full prose
// as well as the submitted excerpt, so a clipped line of dialogue such as
// '我看见…' cannot become the player's actual observation.
export function supportedPersonaGrant(persona, grant, prose, fact) {
    const quote = typeof grant?.quote === 'string' && grant.quote.trim();
    if (!persona || !quote || quote.length < 4 || quote.length > 1200 ||
        typeof prose !== 'string' || typeof fact?.content !== 'string' || !fact.content.trim()) return false;
    const text = /[<\[【]/.test(prose) ? stripTagBlocks(prose, DEFAULT_ASSISTANT_NOISE_TAGS) : prose;
    const body = stripBenignHtml(text);
    const span = findQuoteSpan(body, quote);
    if (!span || /[<>]/.test(quote)) return false;
    const at = span.start;
    if (grant.noticedCue && (typeof grant.noticedCue !== 'string' || !includesQuote(quote, grant.noticedCue))) return false;
    if (grant.distortedContent && (typeof grant.distortedContent !== 'string' || !includesQuote(quote, grant.distortedContent.trim()))) return false;
    const prefix = body.slice(0, at).split(/[。！？；.!?;\n]/u).pop();
    if (/["「『“‘]|如果|假如|假设|要是|以为|梦见|想象|并非|假装|(?:\bif|imagined)\b/iu.test(prefix)) return false;
    const names = [persona.name, ...(Array.isArray(persona.aliases) ? persona.aliases : [])].filter(n => typeof n === 'string' && n.trim());
    // Unmarked first-person narration can belong to the assistant's own
    // character. In player input the second person usually addresses an NPC.
    const pronoun = persona.userInput ? '我(?!们)|\\bI\\b' : '你(?!们)|\\byou\\b';
    const subject = '(?:' + [...names.map(escapeRegExpLiteral), pronoun].join('|') + ')';
    const action = quote.split(/[。！？；.!?;\n]/u)[0].trim();
    const type = grant.sourceType;
    const owner = new RegExp('^' + subject + '\\s*', 'iu');
    const version = typeof grant.distortedContent === 'string' && grant.distortedContent.trim();
    const heard = type === 'HEARSAY' || type === 'RUMOR_FALSE';
    if (heard || type === 'INFERRED') {
        if (!version || version.length < 2 || version === quote || !includesQuote(quote, version) ||
            !matchesPersonaFact(fact.content, version, names)) return false;
    }
    if (heard) {
        const source = typeof grant.sourceNpc === 'string' && grant.sourceNpc.trim();
        if (!source || names.includes(source) || /^(?:我|你|自己|主角|玩家|user)$/i.test(source)) return false;
        const vSpan = findQuoteSpan(quote, version);
        const lead = quote.slice(0, vSpan ? vSpan.start : quote.indexOf(version));
        const speaker = escapeRegExpLiteral(source);
        const told = new RegExp('^' + speaker + '\\s*(?:(?:向|对|跟|给)\\s*' + subject +
            '\\s*(?:说|讲|透露|提|解释|转述)|(?:告诉|转告|告知|提醒|通知|警告|叮嘱|骗|told|informed)了?\\s*' + subject +
            ')|^' + subject + '\\s*(?:听|听到|听见|听说|从|听了|heard)\\s*' + speaker +
            '\\s*(?:说|讲|提|告诉|处得知|那里听说|say)', 'iu');
        const match = told.exec(lead);
        return Boolean(match) && !/[。！？；.!?;\n]/u.test(lead) &&
            !/^(?:的|们)|没|不曾|并不|并非|未|不是|无法|不能|其实|但实际/u.test(lead.slice(match[0].length)) &&
            !explicitlyUnheard(quote, names.concat(['你','我']), version);
    }
    if (/[?？]/.test(quote) || /[“「『"]|(?:却|并|还|竟)?(?:没(?:有)?|未|无法|不曾|不能|不知|不明|并不)|假装|似乎|似是|打算|计划|想要|准备|或许|梦见|假如|倘若|如果|可能会|\b(?:might|did not|never|didn't|pretend)\b/iu.test(action)) return false;
    if (!owner.test(action)) {
        return type === 'WITNESS' && !persona.userInput && !fact.subtle && !fact.requiresAbilities?.length &&
            !version && !grant.sourceNpc && receivedPromise(names,action,prefix,body.slice(at),fact);
    }
    const predicate = action.replace(owner, '');
    if (type === 'INFERRED') return deduced.test(predicate) && predicate.includes(version) &&
        Array.isArray(grant.basisFactIds) && grant.basisFactIds.length > 0;
    if (type === 'WITNESS') {
        if (!observed.test(predicate) || /(?:听到|听见|听清).{0,16}(?:讲|说|转述|告诉|提及)/u.test(predicate)) return false;
        if ((fact.subtle || fact.requiresAbilities?.length) &&
            !(typeof grant.noticedCue === 'string' && grant.noticedCue.trim() && includesQuote(quote, grant.noticedCue))) return false;
    } else if (type === 'ACTOR') {
        if (observed.test(predicate) || !acted.test(predicate)) return false;
    } else return false;
    const bodyAfter = predicate.replace(observed, '').replace(/^[，,：:]\s*/, '');
    const clauses = bodyAfter.split(/[，,]/u).map(s => s.trim()).filter(Boolean);
    const account = clauses[0] || '';
    if (matchesPersonaFact(fact.content, account, names, true)) return true;
    // Allow a subjectless serial-verb continuation witnessed in the same
    // unbroken scene (e.g. "林舟亲眼看见沈星翻开旧簿，皱眉发现名册少了印章"),
    // while still rejecting departures, time-shifts, contrasts, or a new subject.
    if (type === 'WITNESS' && clauses.length >= 2 && clauses.length <= 3) {
        const sightBreak = /离开|离去|离场|走出|出门|关门|消失|不见|走远|回房|转身走|背过身|转过身去/u;
        const clauseBreak = /^(?:却|但|然而|不过|可|只是|随后|后来|不久|片刻|此时|与此同时|另一边|而|之后|事后|同时|这时)|随后|与此同时|另一边/u;
        const leadToken = s => s.match(/^(?:[\p{Script=Han}]{2}|[A-Za-z]{2,})/u)?.[0] || '';
        const firstLead = leadToken(account);
        const factLead = leadToken(fact.content.trim());
        if (!sightBreak.test(account)) {
            for (let i = 1; i < clauses.length; i++) {
                const seg = clauses[i];
                if (clauseBreak.test(seg)) break;
                if (firstLead && seg.startsWith(firstLead)) break;
                if (factLead && seg.startsWith(factLead) && !account.includes(factLead)) break;
                if (matchesPersonaFact(fact.content, seg, names, true)) return true;
                if (sightBreak.test(seg)) break;
            }
        }
    }
    return false;
}

export function npcGrantVerifier(prose, graph, knownRoster = [], options = undefined) {
    return verifyNpcEvidence(prose, graph, knownRoster, options);
}

// Reject a literal denial of hearing the reported words, not a negative
// statement inside the words heard. The quoted recipient must be the subject.
export function explicitlyUnheard(quote, names, words) {
    const end = quote.lastIndexOf(words);
    if (end <= 0) return false;
    const clause = quote.slice(0, end).split(/[。！？；\n]/).pop();
    return names.some(name => {
        if (!name) return false;
        const at = clause.lastIndexOf(name);
        if (at < 0) return false;
        const predicate = clause.slice(at + name.length).trim();
        return /^(?:却|也|并|竟|根本|完全|始终|根本就)*(?:没(?:有)?|未(?:曾|能)?|不曾|无法|不能)(?:能|够)?听(?:到|见|清|说|闻)/.test(predicate)
            && !/[，,、](?:.{0,12})(?:听见|听到|听清|听说|告诉|转告)/.test(predicate);
    });
}
