/**
 * P1 #9: 分段指数 Hub 抑制曲线（平滑衰减主角/高频地点的枢纽泛洪，避免 0.45 硬截断抖动）
 */
export function computeHubDamp(df, visibleSize, { softRatio = 0.22, hardRatio = 0.45 } = {}) {
    if (!Number.isFinite(df) || df <= 0 || !Number.isFinite(visibleSize) || visibleSize < 10) return 1;
    const r = df / visibleSize;
    if (r <= softRatio) return 1;
    if (r <= hardRatio) {
        const t = (r - softRatio) / Math.max(1e-6, hardRatio - softRatio);
        return 1 - 0.72 * t;
    }
    return Math.max(0.03, 0.28 * Math.exp(-7.5 * (r - hardRatio)));
}

export const CHITCHAT_STOPWORDS = new Set([
    '哈哈', '哈哈哈', '哈哈哈哈', '呵呵', '嘿嘿', '嘻嘻', '嗯嗯', '哦哦', '噢噢',
    '好呀', '好的', '好吧', '好哒', '好嘞', '嗯呐', '行吧', '可以', '没问题', '没事', '没事儿', '辛苦', '辛苦了',
    '谢谢', '多谢', '感谢', '不客气', '早安', '早上好', '午安', '晚安', '你好', '您好',
    '再见', '拜拜', '明天见', '回头见', '待会儿', '待会', '稍等', '等下', '等一下',
    '知道了', '收到', '明白', '了解', '确实', '是啊',
    '对啊', '没错', '不错', '挺好', '很好', '还行', '还好', '都可以', '无所谓', '随便',
    '天气', '休息', '歇歇', '一会儿', '一会', '慢点',
    '走吧', '笑死', '笑死了', '我了', '哈哈笑', '怎么了', '干嘛', '加油', '注意', '保重',
    'hi', 'hello', 'hey', 'ok', 'okay', 'yes', 'yeah', 'yep', 'nope', 'thanks', 'thx', 'bye',
    'good', 'morning', 'night', 'welcome', 'sure', 'cool', 'fine', 'alright', 'great', 'nice'
]);

export const GENERIC_EXPANSION_STOPWORDS = new Set([
    '今天', '昨天', '明天', '现在', '刚才', '之前', '以后', '时候', '这里', '那里',
    '地方', '东西', '事情', '问题', '情况', '大家', '众人', '我们', '你们', '他们',
    '自己', '别人', '一起', '开始', '结束', '已经', '还是', '可以', '不能', '没有',
    '知道', '觉得', '认为', '听到', '看到', '发现', '表示', '说道', '继续', '一直',
    '清晨', '上午', '午后', '傍晚', '深夜', '白天', '晚上', '夜里', '中午'
]);
