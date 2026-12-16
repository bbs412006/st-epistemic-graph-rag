/**
 * v1.0 Phase 2 纯函数辅助模块：
 * 1. 角色知情的承诺/伏笔主动唤醒匹配（时间/地点/立约人/物品触发，严格遵守知情白名单）
 * 2. 单向主观关系（A -> B）筛选与紧凑格式化
 * 3. AI 裁判反馈触发词提炼（用于漏召回闭环补词）
 */

const FEEDBACK_STOPWORDS = new Set([
    '我们', '你们', '他们', '她们', '自己', '这里', '那里', '什么', '怎么', '为什么', '哪里', '哪个',
    '时候', '现在', '刚才', '今天', '昨天', '明天', '已经', '还是', '可以', '不能', '没有', '不是',
    '知道', '记得', '听说', '看到', '觉得', '认为', '真的', '到底', '一下', '那个', '这个', '事情',
    '东西', '地方', '关于', '之前', '以后', '然后', '但是', '因为', '所以', '如果', '虽然'
]);

const wordSeg = new Intl.Segmenter('zh', { granularity: 'word' });

export function extractFeedbackTriggerTerms(queryText = '', existingText = '', selfNames = new Set(), maxTerms = 4) {
    const q = String(queryText || '').trim();
    if (!q) return [];
    const selfSet = selfNames instanceof Set
        ? new Set([...selfNames].map(s => String(s || '').trim().toLowerCase()))
        : new Set((Array.isArray(selfNames) ? selfNames : []).map(s => String(s || '').trim().toLowerCase()));
    const existingLower = String(existingText || '').toLowerCase();
    const out = [];
    const seen = new Set();
    for (const part of wordSeg.segment(q.toLowerCase())) {
        if (!part.isWordLike) continue;
        const seg = part.segment.trim();
        if (seg.length < 2 || seg.length > 10) continue;
        if (FEEDBACK_STOPWORDS.has(seg)) continue;
        if (selfSet.has(seg)) continue;
        if (existingLower.includes(seg)) continue;
        if (seen.has(seg)) continue;
        seen.add(seg);
        out.push(seg);
        if (out.length >= maxTerms) break;
    }
    return out;
}

/**
 * 筛选当前角色知情且在当前语境下被主动触发的未兑现约定/伏笔。
 * 严格守门：仅返回 knowers 包含 resolvedNpc 且 createdAtMsg <= currentMsgId 的 open 条目。
 */
export function matchProactiveCommitments(commitmentsMap, {
    resolvedNpc = '',
    currentMsgId = Infinity,
    queryText = '',
    presentNpcs = [],
    currentLocation = '',
    currentStoryTime = '',
    activePersonaId = null,
    personaNames = [],
    maxResults = 3
} = {}) {
    if (!resolvedNpc || !commitmentsMap || typeof commitmentsMap.values !== 'function') return [];
    const maxMsg = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    const qLower = String(queryText || '').toLowerCase();
    const locLower = String(currentLocation || '').toLowerCase();
    const timeLower = String(currentStoryTime || '').toLowerCase();
    const presentSet = new Set((Array.isArray(presentNpcs) ? presentNpcs : []).map(n => String(n || '').trim()).filter(n => n && n !== resolvedNpc));

    const scored = [];
    for (const cmt of commitmentsMap.values()) {
        if (!cmt || cmt.status !== 'open') continue;
        if (Number.isFinite(cmt.createdAtMsg) && cmt.createdAtMsg > maxMsg) continue;
        const knowers = Array.isArray(cmt.knowers) ? cmt.knowers : [];
        if (!knowers.includes(resolvedNpc)) continue;

        const reasons = [];
        let score = 0;

        // 1) 地点触发
        const trigLoc = String(cmt.triggerLocation || '').trim();
        if (trigLoc && trigLoc.length >= 2) {
            const tl = trigLoc.toLowerCase();
            if ((locLower && (locLower.includes(tl) || tl.includes(locLower))) || qLower.includes(tl)) {
                score += 3.0;
                reasons.push(`抵达/提及地点「${trigLoc}」`);
            }
        }

        // 2) 时间锚点触发
        const trigTime = String(cmt.triggerTime || '').trim();
        if (trigTime && trigTime.length >= 2) {
            const tt = trigTime.toLowerCase();
            if ((timeLower && (timeLower.includes(tt) || tt.includes(timeLower))) || qLower.includes(tt)) {
                score += 2.8;
                reasons.push(`时间匹配「${trigTime}」`);
            }
        }

        // 3) 面对立约对象触发（仅当立约对象此刻也在场或在查询中被明确点名）
        const withList = Array.isArray(cmt.withNpcs) ? cmt.withNpcs : [];
        for (const target of withList) {
            const t = String(target || '').trim();
            if (!t || t === resolvedNpc) continue;
            const persona = t === activePersonaId;
            if (!persona && t.startsWith('@user:')) continue;
            const labels = persona ? [...personaNames, '主角', '玩家'] : [t];
            if (presentSet.has(t) || labels.some(s => presentSet.has(s) || (s.length >= 2 && qLower.includes(s.toLowerCase())))) {
                score += 2.2;
                reasons.push(`面对/提及立约对象「${persona ? '主角' : t}」`);
                break;
            }
        }

        // 4) 关联物品/关键词触发
        const items = Array.isArray(cmt.triggerItems) ? cmt.triggerItems : [];
        for (const item of items) {
            const it = String(item || '').trim();
            if (it.length >= 2 && qLower.includes(it.toLowerCase())) {
                score += 2.4;
                reasons.push(`提及关联物「${it}」`);
                break;
            }
        }

        // 5) 近期新建未兑现约定保底轻提醒（近 12 楼内）
        if (score === 0 && Number.isFinite(maxMsg) && Number.isFinite(cmt.createdAtMsg) && (maxMsg - cmt.createdAtMsg) <= 12) {
            score += 0.8;
            reasons.push('近期未兑现约定');
        }

        if (score > 0) {
            scored.push({ commitment: cmt, score, reasons });
        }
    }

    scored.sort((a, b) => (b.score - a.score) || ((b.commitment.createdAtMsg || 0) - (a.commitment.createdAtMsg || 0)));
    return scored.slice(0, maxResults);
}

/**
 * 格式化某角色的单向主观关系列表（仅展示该角色自己的主观判断，严禁跨角色共享）。
 */
export function selectSubjectiveRelations(relationsObj, { presentNpcs = [], queryText = '', maxCount = 4 } = {}) {
    if (!relationsObj || typeof relationsObj !== 'object') return [];
    const qLower = String(queryText || '').toLowerCase();
    const presentSet = new Set((Array.isArray(presentNpcs) ? presentNpcs : []).map(n => String(n || '').trim()));
    const list = [];
    for (const [target, rel] of Object.entries(relationsObj)) {
        if (!target || target.startsWith('@user:') || !rel || typeof rel !== 'object') continue;
        if (!rel.stance && !rel.note && !rel.trust) continue;
        let priority = 0;
        if (presentSet.has(target)) priority += 3;
        if (target.length >= 2 && qLower.includes(target.toLowerCase())) priority += 2;
        if (/^(?:玩家|主角|\{\{user\}\}|\{user\}|user)$/i.test(target)) priority += 1.5;
        list.push({ target, ...rel, priority });
    }
    list.sort((a, b) => (b.priority - a.priority) || ((b.updatedAtMsg ?? -1) - (a.updatedAtMsg ?? -1)));
    return list.slice(0, maxCount);
}
