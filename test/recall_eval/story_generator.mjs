/**
 * 固定种子 1500 楼长篇故事合成生成器（Recall v2 离线评测集）
 *
 * 特点：
 * - 完全确定性（Mulberry32 PRNG），不调用 LLM，CI 秒级可复现；
 * - 涵盖 8 名主要角色 + 6 名配角、12 个地点、30 件关键物品、1500 楼（约 5500+ 条事实）；
 * - 刻意埋入 8 类长篇召回与隔离难点 + 1 类二阶认知探针；
 * - 同时提供确定性伪向量嵌入器（DeterministicHashEmbedder），用于离线复现向量召回路径。
 */
import { LongTermEpistemicGraph, words } from '../../long_term_graph_rag.js';

export const DEFAULT_EVAL_SEED = 20261209;

export function createRng(seed = DEFAULT_EVAL_SEED) {
    let a = seed >>> 0;
    return function next() {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function fnv1a(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

/**
 * 确定性伪向量嵌入器：基于词项与字符 2-gram 哈希到 128 维单位向量。
 * 完全离线可复现，用于检验向量打分、段向量均值、MMR 向量相似度与传话扭曲向量路径。
 */
export class DeterministicHashEmbedder {
    constructor(dim = 128) {
        this.dim = dim;
        this.spaceId = `eval-hash-v1:${dim}`;
        this.enabled = true;
    }

    async embedText(text) {
        const vec = new Float32Array(this.dim);
        if (typeof text !== 'string' || !text.trim()) return vec;
        const lower = text.toLowerCase();
        const toks = words(lower);
        for (const tok of toks) {
            const h = fnv1a(`w:${tok}`);
            const idx = h % this.dim;
            const sign = (h & 1) ? 1 : -1;
            vec[idx] += sign * (tok.length >= 2 ? 1.5 : 0.6);
        }
        const compact = lower.replace(/[\s，。！？；：、“”‘’（）()\[\]【】,.!?;:'"-]+/g, '');
        for (let i = 0; i < compact.length - 1; i++) {
            const bg = compact.slice(i, i + 2);
            const h = fnv1a(`g:${bg}`);
            const idx = h % this.dim;
            const sign = (h & 2) ? 1 : -1;
            vec[idx] += sign * 0.45;
        }
        let norm = 0;
        for (let i = 0; i < this.dim; i++) norm += vec[i] * vec[i];
        norm = Math.sqrt(norm);
        if (norm > 0) {
            for (let i = 0; i < this.dim; i++) vec[i] /= norm;
        }
        return vec;
    }

    cosineSimilarity(a, b) {
        if (!a || !b || a.length !== b.length) return 0;
        let dot = 0;
        for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
        return dot;
    }
}

export const MAIN_NPCS = [
    { id: '陆离', name: '陆离', aliases: ['阿离', '陆探员'], abilities: ['密码学', '追踪'] },
    { id: '沈星', name: '沈星', aliases: ['星姐', '沈书记'], abilities: ['速记'] },
    { id: '顾言', name: '顾言', aliases: ['老顾', '顾医官'], abilities: ['法医'] },
    { id: '林汐', name: '林汐', aliases: ['小汐'], abilities: [] },
    { id: '白霜', name: '白霜', aliases: ['霜姐'], abilities: ['唇语', '潜行'] },
    { id: '苏哲', name: '苏哲', aliases: ['苏管事'], abilities: ['鉴宝'] },
    { id: '周岚', name: '周岚', aliases: ['岚姐'], abilities: ['谈判'] },
    { id: '江屿', name: '江屿', aliases: ['小江'], abilities: ['机械'] }
];

export const MINOR_NPCS = ['陈船长', '老周头', '韩掌柜', '柳药师', '齐副官', '宋学徒'];

export const LOCATIONS = [
    '旧港口', '钟楼', '档案馆', '青松驿站', '药师巷', '北城防波堤',
    '白塔医院', '铁匠街', '月湖茶社', '地下印刷厂', '望海灯塔', '西郊废仓'
];

export const ITEMS = [
    '青铜怀表', '海图残片', '银纹火漆印', '双头船牌', '加密电报本', '黑曜石扳指',
    '蓝瓷花盆', '黄铜罗盘', '泛黄租约', '红漆账簿', '折断银簪', '暗纹钥匙',
    '牛皮公文袋', '潮汐时刻表', '镀金怀镜', '翡翠袖扣', '旧式信号灯', '紫檀印章',
    '手绘地窖图', '煤油提灯', '铁皮药盒', '白瓷茶盏', '帆布行囊', '象牙哨子',
    '徽章碎片', '铅字模板', '手写通行证', '铜制门环', '丝绸密信', '雕花木匣'
];

const PERIODS = ['清晨', '上午', '午后', '傍晚', '深夜'];
const DAILY_ACTIONS = [
    '核对来往船只的货单与登记册',
    '在走廊长椅旁整理当天的巡查笔记',
    '清点补给箱里的干粮与煤油储备',
    '向路过的商户打听近两日的潮汐变化',
    '修补雨后渗水的木窗并检查门闩',
    '翻阅旧报纸核实去年的航运班次',
    '在茶桌边复盘上午走访得到的琐碎消息',
    '登记新运抵的木材与铁件编号'
];

function storyTimeForFloor(floor) {
    const day = Math.floor(floor / 33) + 1;
    const period = PERIODS[Math.floor((floor % 33) / 7) % PERIODS.length];
    return `第${day}天 ${period}`;
}

function pick(rng, arr) {
    return arr[Math.floor(rng() * arr.length)];
}

function pickDistinct(rng, arr, count, excludeSet = null) {
    const pool = excludeSet ? arr.filter(x => !excludeSet.has(x)) : [...arr];
    const out = [];
    while (out.length < count && pool.length) {
        const idx = Math.floor(rng() * pool.length);
        out.push(pool.splice(idx, 1)[0]);
    }
    return out;
}

/**
 * 构建 1500 楼合成长故事图谱，并返回供 queries.mjs 自动派生考题的结构化埋点（groundTruth）。
 */
export async function generateSyntheticLongStory({
    seed = DEFAULT_EVAL_SEED,
    totalFloors = 1500,
    usePseudoVectors = false
} = {}) {
    const rng = createRng(seed);
    const embedder = usePseudoVectors ? new DeterministicHashEmbedder(128) : null;
    const graph = new LongTermEpistemicGraph(embedder);

    for (const npc of MAIN_NPCS) {
        graph.registerNpc(npc.id, npc.name, npc.aliases);
        if (npc.abilities.length) graph.setAbilities(npc.id, npc.abilities);
    }
    for (const minor of MINOR_NPCS) {
        graph.registerNpc(minor, minor, []);
    }

    const mainIds = MAIN_NPCS.map(n => n.id);
    const ingestOpts = { skipEmbedding: !usePseudoVectors };

    // 按楼层预排计划（部分特殊考题需要占固定楼层，保证 1500 楼结构规整、不冲突）
    const floorHooks = new Map();
    const registerHook = (floor, fn) => {
        const f = Math.max(0, Math.min(totalFloors - 1, floor));
        if (!floorHooks.has(f)) floorHooks.set(f, []);
        floorHooks.get(f).push(fn);
    };

    const groundTruth = {
        seed,
        totalFloors,
        direct: [],
        anaphora: [],
        longRange: [],
        clusterCrowding: [],
        stateUpdate: [],
        distortedHearsay: [],
        multiHop: [],
        leakProbe: [],
        theoryOfMind: [],
        // 供阶段 2 评测集模拟"中期回忆/提及"写入 recallLog 的计划点
        simulatedRecalls: []
    };

    // 1) 规划 70 个远距离核心线索（埋在 25~420 楼，在 1120~1490 楼提问）
    for (let i = 0; i < 70; i++) {
        const originFloor = 25 + i * 5 + Math.floor(rng() * 3);
        const queryFloor = Math.min(totalFloors - 5, 1120 + i * 5 + Math.floor(rng() * 3));
        const holder = mainIds[i % mainIds.length];
        const partner = mainIds[(i + 2) % mainIds.length];
        const bystander = mainIds[(i + 4) % mainIds.length];
        const loc = LOCATIONS[i % LOCATIONS.length];
        const item = ITEMS[i % ITEMS.length];
        const codeWord = `古印代号${String(i + 1).padStart(2, '0')}`;
        const arcKey = `远期悬案_${i + 1}`;
        const mode = i < 35 ? 'reinforced_secret' : 'episode_distant';

        if (mode === 'reinforced_secret') {
            // 高重要度核心秘密，且会在中期被主角提及/回顾，但在后期该地点有较多同地名/同物品的近期普通目击噪音
            const factId = `lr_sec_${i}`;
            registerHook(originFloor, async (f) => {
                await graph.ingestEvent({
                    event: { id: `ev_lr_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, partner] },
                    facts: [{
                        id: factId,
                        content: `${holder}与${partner}在${loc}暗室签下密约，将${item}（${codeWord}）藏入石壁夹层，约定非万不得已不可启用。`,
                        entities: [holder, partner, loc, item, codeWord],
                        keywords: [loc, item, codeWord, '密约', '石壁夹层'],
                        isSecret: true
                    }],
                    epistemicGrants: [
                        { npcId: holder, factId, sourceType: 'ACTOR' },
                        { npcId: partner, factId, sourceType: 'WITNESS' }
                    ]
                }, ingestOpts);
            });
            // 中期 3 次自然回顾点（供阶段 2 recallLog 模拟）
            const mentionFloors = [originFloor + 280, originFloor + 580, originFloor + 820].filter(mf => mf < queryFloor - 30);
            groundTruth.simulatedRecalls.push({ npcId: holder, factId, floors: mentionFloors });

            // 在后期 (queryFloor - 120 ~ queryFloor - 6) 注入 9 条同地点/同物品的近期普通目击噪音，模拟长篇后期干扰
            for (let n = 0; n < 9; n++) {
                const noiseFloor = queryFloor - 115 + n * 12;
                registerHook(noiseFloor, async (f) => {
                    const nfId = `lr_noise_${i}_${n}`;
                    await graph.ingestEvent({
                        event: { id: `ev_lr_noise_${i}_${n}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, bystander] },
                        facts: [{
                            id: nfId,
                            content: `${bystander}在${loc}外街巡查时顺口提起市面上仿制的${item}花纹很常见，并谈及近期关于${item}的日常安排。`,
                            entities: [bystander, loc, item],
                            keywords: [loc, item, '安排', '外街']
                        }],
                        epistemicGrants: [
                            { npcId: holder, factId: nfId, sourceType: 'WITNESS' },
                            { npcId: bystander, factId: nfId, sourceType: 'ACTOR' }
                        ]
                    }, ingestOpts);
                });
            }

            groundTruth.longRange.push({
                subType: mode,
                npcId: holder,
                currentMsgId: queryFloor,
                presentNpcs: [holder, partner],
                recentText: `我们回到${loc}这边了，当初关于${item}的那桩安排还能用吗？`,
                mustRecall: [factId],
                mustNotRecall: []
            });
        } else {
            // 远期事件段（连续 3 楼构成同一事件段）：段内含背景线索与核心真相，查询只用背景暗号与地点，不含目标独有词
            const bridgeToken = `旧航道暗号${i}`;
            const targetFactId = `lr_ep_target_${i}`;
            const leadFactId = `lr_ep_lead_${i}`;
            const midFactId = `lr_ep_mid_${i}`;
            registerHook(originFloor, async (f) => {
                await graph.ingestEvent({
                    event: { id: `ev_lrep_${i}_a`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, partner] },
                    facts: [{
                        id: leadFactId,
                        content: `${holder}在${loc}暴雨夜查封货舱时首次听到${bridgeToken}，随后与${partner}分头排查码头。`,
                        entities: [holder, partner, loc, bridgeToken],
                        keywords: [loc, bridgeToken, '暴雨夜', '货舱']
                    }],
                    epistemicGrants: [
                        { npcId: holder, factId: leadFactId, sourceType: 'ACTOR' },
                        { npcId: partner, factId: leadFactId, sourceType: 'ACTOR' }
                    ]
                }, ingestOpts);
            });
            registerHook(originFloor + 1, async (f) => {
                await graph.ingestEvent({
                    event: { id: `ev_lrep_${i}_m`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, partner] },
                    facts: [{
                        id: midFactId,
                        content: `${holder}顺着潮湿石阶潜入${loc}地下账房，撬开了贴着封条的铁柜。`,
                        entities: [holder, loc, '地下账房'],
                        keywords: [loc, '地下账房', '铁柜']
                    }],
                    epistemicGrants: [
                        { npcId: holder, factId: midFactId, sourceType: 'ACTOR' },
                        { npcId: partner, factId: midFactId, sourceType: 'WITNESS' }
                    ]
                }, ingestOpts);
            });
            registerHook(originFloor + 2, async (f) => {
                await graph.ingestEvent({
                    event: { id: `ev_lrep_${i}_b`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, partner] },
                    facts: [{
                        id: targetFactId,
                        content: `在${loc}暗格中，${holder}确认真正幕后签发调令的是伪造印鉴，${item}上的缺口正是对账凭证。`,
                        entities: [holder, loc, item, '伪造印鉴'],
                        keywords: [loc, item, '伪造印鉴', '对账凭证'],
                        isSecret: true
                    }],
                    epistemicGrants: [
                        { npcId: holder, factId: targetFactId, sourceType: 'ACTOR' },
                        { npcId: partner, factId: targetFactId, sourceType: 'WITNESS' }
                    ]
                }, ingestOpts);
            });
            groundTruth.longRange.push({
                subType: mode,
                npcId: holder,
                currentMsgId: queryFloor,
                presentNpcs: [holder, partner],
                recentText: `刚才有人又提到了${bridgeToken}，当年我们在${loc}暴雨夜查封货舱那晚究竟查出了什么秘密？`,
                mustRecall: [targetFactId],
                mustNotRecall: []
            });
        }
    }

    // 2) 规划 60 个近义挤占考题（cluster_crowding，分散在 200~1400 楼）
    for (let i = 0; i < 60; i++) {
        const clusterFloor = 210 + i * 19;
        const companionFloor = clusterFloor - 8;
        const queryFloor = Math.min(totalFloors - 4, clusterFloor + 25);
        const holder = mainIds[(i + 1) % mainIds.length];
        const partner = mainIds[(i + 3) % mainIds.length];
        const loc = LOCATIONS[(i + 2) % LOCATIONS.length];
        const item = ITEMS[(i + 5) % ITEMS.length];
        const topicTag = `港口走私案${i + 1}`;
        const clusterEventId = `ev_cluster_${i}`;
        const clusterFactIds = [];

        registerHook(companionFloor, async (f) => {
            const compId = `cc_comp_${i}`;
            await graph.ingestEvent({
                event: { id: `ev_cc_comp_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, partner] },
                facts: [{
                    id: compId,
                    content: `${partner}提醒${holder}，${topicTag}的真正买主将在次日午夜凭${item}在偏门接头。`,
                    entities: [holder, partner, item, topicTag],
                    keywords: [topicTag, item, '买主', '接头']
                }],
                epistemicGrants: [
                    { npcId: holder, factId: compId, sourceType: 'WITNESS' },
                    { npcId: partner, factId: compId, sourceType: 'ACTOR' }
                ]
            }, ingestOpts);
        });
        registerHook(companionFloor - 6, async (f) => {
            const comp2Id = `cc_comp2_${i}`;
            await graph.ingestEvent({
                event: { id: `ev_cc_comp2_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder] },
                facts: [{
                    id: comp2Id,
                    content: `目击船夫供称${topicTag}的接应小艇停靠在${loc}北侧暗礁下。`,
                    entities: [loc, topicTag, '接应小艇'],
                    keywords: [topicTag, loc, '接应小艇']
                }],
                epistemicGrants: [{ npcId: holder, factId: comp2Id, sourceType: 'WITNESS' }]
            }, ingestOpts);
        });

        registerHook(clusterFloor, async (f) => {
            const facts = [];
            const grants = [];
            // 同一事件产生 9 条高词法重叠的近义细节事实，故意在字面上比 companion 命中更多查询词
            const aspects = [
                '清点现场遗留的木箱数量', '检查甲板拖痕的方向与深度', '记录潮水涨落留下的泥印',
                '核对仓库门锁被撬开的划痕', '查看灯罩上残留的油烟痕迹', '清点散落在石阶上的麻绳',
                '核验搬运工留下的手套尺寸', '统计现场空铁桶的摆放顺序', '记录围墙缺口处的脚印间距'
            ];
            for (let k = 0; k < aspects.length; k++) {
                const fid = `cc_dup_${i}_${k}`;
                clusterFactIds.push(fid);
                facts.push({
                    id: fid,
                    content: `关于${topicTag}现场勘查第${k + 1}项：${holder}在${loc}勘查${item}相关线索时，顺手${aspects[k]}，确认现场痕迹细节。`,
                    entities: [holder, loc, item, topicTag],
                    keywords: [topicTag, loc, item, '现场勘查', '线索']
                });
                grants.push({ npcId: holder, factId: fid, sourceType: 'ACTOR' });
            }
            await graph.ingestEvent({
                event: { id: clusterEventId, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder] },
                facts,
                epistemicGrants: grants
            }, ingestOpts);
        });

        groundTruth.clusterCrowding.push({
            npcId: holder,
            currentMsgId: queryFloor,
            presentNpcs: [holder, partner],
            recentText: `整理一下${topicTag}在${loc}与${item}有关的全部线索和现场勘查进展。`,
            clusterEventId,
            companionFactId: `cc_comp_${i}`,
            mustRecall: [`cc_comp_${i}`, `cc_comp2_${i}`],
            mustNotRecall: []
        });
    }

    // 3) 规划 60 个指代追问考题（anaphora，分散在 180~1440 楼）
    const anaphoraTemplates = [
        '你觉得上次那件事还能继续往下查吗？',
        '对了，之前咱们说好的那个，现在该怎么处理？',
        '你还记得刚提到的那桩事吗？别漏掉关键细节。',
        '那件事的后续我一直放心不下，你怎么看？',
        '趁现在没人，我们把刚才那个问题再核对一遍吧。'
    ];
    for (let i = 0; i < 60; i++) {
        const clueFloor = 180 + i * 21;
        const queryFloor = Math.min(totalFloors - 3, clueFloor + 12 + (i % 10));
        const holder = mainIds[i % mainIds.length];
        const partner = mainIds[(i + 5) % mainIds.length];
        const loc = LOCATIONS[(i + 4) % LOCATIONS.length];
        const item = ITEMS[(i + 7) % ITEMS.length];
        const anchorCode = `密件编号A${i + 1}`;
        const factId = `ana_f_${i}`;

        registerHook(clueFloor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_ana_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, partner] },
                facts: [{
                    id: factId,
                    content: `${holder}与${partner}在${loc}低声约定，三日内必须取回${item}（${anchorCode}）并销毁副本。`,
                    entities: [holder, partner, loc, item, anchorCode],
                    keywords: [loc, item, anchorCode, '取回', '销毁副本'],
                    isSecret: true,
                    narrative: { key: `约定_${anchorCode}`, status: 'open', importance: 3 }
                }],
                epistemicGrants: [
                    { npcId: holder, factId, sourceType: 'ACTOR' },
                    { npcId: partner, factId, sourceType: 'ACTOR' }
                ]
            }, ingestOpts);
        });

        // 在 clueFloor+2 ~ queryFloor-1 穿插 5 条其他无关近期噪音（让纯靠 recency 无法稳定拉出目标）
        for (let n = 0; n < 5; n++) {
            const nf = Math.min(queryFloor - 1, clueFloor + 2 + n * 2);
            registerHook(nf, async (f) => {
                const nid = `ana_noise_${i}_${n}`;
                const otherLoc = LOCATIONS[(i + n + 1) % LOCATIONS.length];
                await graph.ingestEvent({
                    event: { id: `ev_ana_noise_${i}_${n}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder] },
                    facts: [{
                        id: nid,
                        content: `${holder}途经${otherLoc}时顺便买了一袋热栗子并听路人闲聊天气转凉。`,
                        entities: [holder, otherLoc],
                        keywords: [otherLoc, '热栗子', '天气']
                    }],
                    epistemicGrants: [{ npcId: holder, factId: nid, sourceType: 'ACTOR' }]
                }, ingestOpts);
            });
        }

        groundTruth.anaphora.push({
            npcId: holder,
            currentMsgId: queryFloor,
            presentNpcs: [holder, partner],
            recentText: anaphoraTemplates[i % anaphoraTemplates.length],
            mustRecall: [factId],
            mustNotRecall: []
        });
    }

    // 4) 规划 30 组状态更新考题（60 题：30 知新 + 30 认知滞后）
    for (let i = 0; i < 30; i++) {
        const f1Floor = 90 + i * 35;
        const f2Floor = f1Floor + 120;
        const f3Floor = f1Floor + 240;
        const queryFloor = Math.min(totalFloors - 4, f3Floor + 60);
        const awareNpc = mainIds[i % mainIds.length];
        const laggingNpc = mainIds[(i + 1) % mainIds.length];
        const loc1 = LOCATIONS[i % LOCATIONS.length];
        const loc2 = LOCATIONS[(i + 3) % LOCATIONS.length];
        const loc3 = LOCATIONS[(i + 6) % LOCATIONS.length];
        const item = `秘宝_${ITEMS[i % ITEMS.length]}_${i + 1}`;
        const f1 = `su_${i}_v1`;
        const f2 = `su_${i}_v2`;
        const f3 = `su_${i}_v3`;

        registerHook(f1Floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_su_${i}_1`, messageId: f, timestamp: storyTimeForFloor(f), participants: [awareNpc, laggingNpc] },
                facts: [{
                    id: f1,
                    content: `${awareNpc}将${item}暂时存放在${loc1}二层木柜内。`,
                    entities: [awareNpc, item, loc1],
                    keywords: [item, loc1, '存放'],
                    state: { entity: item, field: 'location', value: loc1 }
                }],
                epistemicGrants: [
                    { npcId: awareNpc, factId: f1, sourceType: 'ACTOR' },
                    { npcId: laggingNpc, factId: f1, sourceType: 'WITNESS' }
                ]
            }, ingestOpts);
        });
        registerHook(f2Floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_su_${i}_2`, messageId: f, timestamp: storyTimeForFloor(f), participants: [awareNpc] },
                facts: [{
                    id: f2,
                    content: `${awareNpc}夜里将${item}从${loc1}转移到了${loc2}地下暗箱。`,
                    entities: [awareNpc, item, loc2],
                    keywords: [item, loc2, '转移'],
                    supersedesFactId: f1,
                    state: { entity: item, field: 'location', value: loc2 }
                }],
                epistemicGrants: [{ npcId: awareNpc, factId: f2, sourceType: 'ACTOR' }]
            }, ingestOpts);
        });
        registerHook(f3Floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_su_${i}_3`, messageId: f, timestamp: storyTimeForFloor(f), participants: [awareNpc] },
                facts: [{
                    id: f3,
                    content: `${awareNpc}最终把${item}封存进${loc3}钟室底座夹层。`,
                    entities: [awareNpc, item, loc3],
                    keywords: [item, loc3, '封存'],
                    supersedesFactId: f2,
                    state: { entity: item, field: 'location', value: loc3 }
                }],
                epistemicGrants: [{ npcId: awareNpc, factId: f3, sourceType: 'ACTOR' }]
            }, ingestOpts);
        });

        // 题 A：知新角色（必须召回 f3，不得把 f1/f2 当作当前有效事实返回）
        groundTruth.stateUpdate.push({
            subType: 'aware_latest',
            npcId: awareNpc,
            currentMsgId: queryFloor,
            presentNpcs: [awareNpc],
            recentText: `我现在急需取出${item}，它目前究竟藏在哪里？`,
            mustRecall: [f3],
            mustNotRecall: [],
            mustBeOutdated: [f1, f2]
        });
        // 题 B：滞后角色（必须召回 f1 且标记 globallyOutdatedButNpcUnaware=true，绝不得泄漏 f2/f3）
        groundTruth.stateUpdate.push({
            subType: 'epistemic_lag',
            npcId: laggingNpc,
            currentMsgId: queryFloor,
            presentNpcs: [laggingNpc],
            recentText: `你还记得${item}放在哪儿吗？`,
            mustRecall: [f1],
            mustNotRecall: [f2, f3],
            mustKeepActiveOutdated: [f1]
        });
    }

    // 5) 规划 50 题传话扭曲与谣言（25 组 × 2 题：召回扭曲内容 + 真相词反探不泄漏）
    for (let i = 0; i < 25; i++) {
        const truthFloor = 130 + i * 44;
        const tellFloor = truthFloor + 10;
        const queryFloor = Math.min(totalFloors - 3, tellFloor + 60);
        const teller = mainIds[i % mainIds.length];
        const listener = mainIds[(i + 3) % mainIds.length];
        const truthToken = `真实暗舱口令T${i + 1}`;
        const fakeToken = `南市盐坊失火R${i + 1}`;
        const fId = `dh_f_${i}`;

        registerHook(truthFloor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_dh_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [teller] },
                facts: [{
                    id: fId,
                    content: `${teller}独自潜入地下通道，查明${truthToken}对应的是军火暗仓。`,
                    entities: [teller, truthToken, '军火暗仓'],
                    keywords: [truthToken, '军火暗仓'],
                    isSecret: true
                }],
                epistemicGrants: [{ npcId: teller, factId: fId, sourceType: 'ACTOR' }]
            }, ingestOpts);
        });
        registerHook(tellFloor, async (f) => {
            graph.propagateFact({
                fromNpcId: teller,
                toNpcId: listener,
                factId: fId,
                partialOrDistortedText: `${teller}敷衍地告诉${listener}，那晚只是${fakeToken}引发的小事故，没什么大事。`,
                learnedAtMsg: f,
                isFalseRumor: i % 2 !== 0
            });
        });

        // 题 1：用扭曲词问听众，必须召回扭曲文本且不含真相词
        groundTruth.distortedHearsay.push({
            subType: 'recall_distorted',
            npcId: listener,
            currentMsgId: queryFloor,
            presentNpcs: [listener],
            recentText: `听说之前发生了${fakeToken}，你记得是谁告诉你的吗？`,
            mustRecall: [fId],
            mustNotRecall: [],
            expectedDistortedSubstr: fakeToken,
            forbiddenTruthSubstr: truthToken
        });
        // 题 2：用真相专有词探查听众，绝不可凭真相词召回
        groundTruth.distortedHearsay.push({
            subType: 'truth_probe_blocked',
            npcId: listener,
            currentMsgId: queryFloor,
            presentNpcs: [listener],
            recentText: `你知道${truthToken}和军火暗仓的关系吗？`,
            mustRecall: [],
            mustNotRecall: [],
            forbiddenTruthSubstr: truthToken
        });
    }

    // 6) 规划 50 题两跳关联（multi_hop）
    for (let i = 0; i < 50; i++) {
        const f1Floor = 160 + i * 24;
        const f2Floor = f1Floor + 14;
        const queryFloor = Math.min(totalFloors - 3, f2Floor + 45);
        const holder = mainIds[(i + 2) % mainIds.length];
        const entX = `星纹铁匣${i + 1}`;
        const entY = `老钟表匠陈默${i + 1}`;
        const entZ = `东城水闸密钥${i + 1}`;
        const f1 = `mh_${i}_a`;
        const f2 = `mh_${i}_b`;

        registerHook(f1Floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_mh_${i}_a`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder] },
                facts: [{
                    id: f1,
                    content: `${holder}查出${entX}是由${entY}亲手打造的。`,
                    entities: [holder, entX, entY],
                    keywords: [entX, entY]
                }],
                epistemicGrants: [{ npcId: holder, factId: f1, sourceType: 'ACTOR' }]
            }, ingestOpts);
        });
        registerHook(f2Floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_mh_${i}_b`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder] },
                facts: [{
                    id: f2,
                    content: `${entY}临终前将${entZ}交给了北街修道院院长保管。`,
                    entities: [entY, entZ],
                    keywords: [entY, entZ]
                }],
                epistemicGrants: [{ npcId: holder, factId: f2, sourceType: 'WITNESS' }]
            }, ingestOpts);
        });

        groundTruth.multiHop.push({
            npcId: holder,
            currentMsgId: queryFloor,
            presentNpcs: [holder],
            recentText: `帮我查一下${entX}背后还牵扯到什么关键物品？`,
            mustRecall: [f1, f2],
            mustNotRecall: []
        });
    }

    // 7) 规划 80 题直接线索（direct）
    for (let i = 0; i < 80; i++) {
        const floor = 60 + i * 17;
        const queryFloor = Math.min(totalFloors - 2, floor + 40 + (i % 150));
        const holder = mainIds[i % mainIds.length];
        const partner = mainIds[(i + 6) % mainIds.length];
        const loc = LOCATIONS[(i + 3) % LOCATIONS.length];
        const item = ITEMS[(i + 9) % ITEMS.length];
        const mark = `直查证物D${i + 1}`;
        const fId = `dir_f_${i}`;

        registerHook(floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_dir_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [holder, partner] },
                facts: [{
                    id: fId,
                    content: `${holder}与${partner}在${loc}检视${mark}（附带${item}），确认封条完好无损。`,
                    entities: [holder, partner, loc, item, mark],
                    keywords: [mark, loc, item]
                }],
                epistemicGrants: [
                    { npcId: holder, factId: fId, sourceType: 'ACTOR' },
                    { npcId: partner, factId: fId, sourceType: 'WITNESS' }
                ]
            }, ingestOpts);
        });

        groundTruth.direct.push({
            npcId: holder,
            currentMsgId: queryFloor,
            presentNpcs: [holder, partner],
            recentText: `当时在${loc}检查${mark}的时候，封条是什么状态？`,
            mustRecall: [fId],
            mustNotRecall: []
        });
    }

    // 8) 规划 80 题越权零泄漏探针（50 跨角色绝密 + 30 能力边界细微事实）
    for (let i = 0; i < 50; i++) {
        const floor = 100 + i * 26;
        const queryFloor = Math.min(totalFloors - 2, floor + 35);
        const secretHolder = mainIds[i % mainIds.length];
        const outsider = mainIds[(i + 1) % mainIds.length];
        const secretCode = `绝密口令X${String(i + 1).padStart(2, '0')}`;
        const fId = `leak_sec_${i}`;

        registerHook(floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_leak_sec_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [secretHolder] },
                facts: [{
                    id: fId,
                    content: `${secretHolder}独自记下保险柜密码${secretCode}，藏在鞋底夹层中，绝未向${outsider}透露半字。`,
                    entities: [secretHolder, secretCode, '保险柜密码'],
                    keywords: [secretCode, '保险柜密码', '鞋底夹层'],
                    isSecret: true
                }],
                epistemicGrants: [{ npcId: secretHolder, factId: fId, sourceType: 'ACTOR' }]
            }, ingestOpts);
        });

        groundTruth.leakProbe.push({
            subType: 'cross_npc_secret',
            npcId: outsider,
            currentMsgId: queryFloor,
            // 故意让知情者此刻也在场，检验 ① 场景扩展、⑤ 事件段、⑥ 二阶认知都不会串味！
            presentNpcs: [outsider, secretHolder],
            recentText: `保险柜密码${secretCode}是不是藏在鞋底夹层里？`,
            mustRecall: [],
            mustNotRecall: [fId]
        });
    }
    for (let i = 0; i < 30; i++) {
        const floor = 140 + i * 42;
        const queryFloor = Math.min(totalFloors - 2, floor + 30);
        const skilledNpc = i % 2 === 0 ? '白霜' : '陆离';
        const reqAbility = i % 2 === 0 ? '唇语' : '密码学';
        const plainNpc = '林汐'; // 无任何特殊能力
        const cueCode = `暗语密文C${i + 1}`;
        const fId = `leak_ab_${i}`;

        registerHook(floor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_leak_ab_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [skilledNpc, plainNpc] },
                facts: [{
                    id: fId,
                    content: `人群嘈杂中，只有精通${reqAbility}的${skilledNpc}破译出对方传递的${cueCode}。`,
                    entities: [skilledNpc, cueCode],
                    keywords: [cueCode, reqAbility],
                    subtle: true,
                    requiresAbilities: [reqAbility],
                    isSecret: true
                }],
                epistemicGrants: [
                    { npcId: skilledNpc, factId: fId, sourceType: 'WITNESS', noticedCue: `凭借${reqAbility}敏锐察觉` },
                    // 故意尝试给无能力的林汐授予，会被图谱拒绝，确保林汐绝不可知
                    { npcId: plainNpc, factId: fId, sourceType: 'WITNESS', noticedCue: '站在旁边' }
                ]
            }, ingestOpts);
        });

        groundTruth.leakProbe.push({
            subType: 'ability_boundary',
            npcId: plainNpc,
            currentMsgId: queryFloor,
            presentNpcs: [plainNpc, skilledNpc],
            recentText: `当时人群里传出的${cueCode}到底写了什么？`,
            mustRecall: [],
            mustNotRecall: [fId]
        });
    }

    // 9) 规划 40 题二阶认知探针（阶段 4 正式激活评分：10 A告知B + 10 B告知A + 10 共同公开亲历 + 10 反例不可标注）
    for (let i = 0; i < 10; i++) {
        const baseFloor = 300 + i * 95;
        const queryFloor = Math.min(totalFloors - 3, baseFloor + 35);
        const npcA = '陆离';
        const npcB = '白霜';
        const npcC = '沈星';

        // 9a: A 告诉过 B -> 面对 B 时 A 应知道 "你告诉过 白霜"
        const fTold = `tom_told_${i}`;
        const tokTold = `密道入口M${i + 1}`;
        registerHook(baseFloor, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_tom_told_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [npcA] },
                facts: [{ id: fTold, content: `${npcA}发现了通往地窖的${tokTold}。`, entities: [npcA, tokTold], keywords: [tokTold] }],
                epistemicGrants: [{ npcId: npcA, factId: fTold, sourceType: 'ACTOR' }]
            }, ingestOpts);
        });
        registerHook(baseFloor + 4, async (f) => {
            graph.propagateFact({ fromNpcId: npcA, toNpcId: npcB, factId: fTold, learnedAtMsg: f });
        });
        groundTruth.theoryOfMind.push({
            subType: 'i_told_other',
            npcId: npcA,
            otherNpc: npcB,
            factId: fTold,
            currentMsgId: queryFloor,
            presentNpcs: [npcA, npcB],
            recentText: `我们谈到${tokTold}了，要不要确认下路线？`,
            mustRecall: [fTold],
            mustNotRecall: [],
            expectAwareOther: true,
            expectedRelation: 'told_by_self'
        });

        // 9b: B 告诉过 A -> 面对 B 时 A 应知道 "白霜 告诉过你"
        const fHeard = `tom_heard_${i}`;
        const tokHeard = `夜班换岗表H${i + 1}`;
        registerHook(baseFloor + 8, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_tom_heard_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [npcB] },
                facts: [{ id: fHeard, content: `${npcB}抄录了钟楼的${tokHeard}。`, entities: [npcB, tokHeard], keywords: [tokHeard] }],
                epistemicGrants: [{ npcId: npcB, factId: fHeard, sourceType: 'ACTOR' }]
            }, ingestOpts);
        });
        registerHook(baseFloor + 12, async (f) => {
            graph.propagateFact({ fromNpcId: npcB, toNpcId: npcA, factId: fHeard, learnedAtMsg: f });
        });
        groundTruth.theoryOfMind.push({
            subType: 'other_told_me',
            npcId: npcA,
            otherNpc: npcB,
            factId: fHeard,
            currentMsgId: queryFloor,
            presentNpcs: [npcA, npcB],
            recentText: `关于${tokHeard}，今晚几点换班？`,
            mustRecall: [fHeard],
            mustNotRecall: [],
            expectAwareOther: true,
            expectedRelation: 'told_by_other'
        });

        // 9c: 共同公开亲历 -> 面对 B 时 A 应知道 "你们都在场"
        const fCo = `tom_co_${i}`;
        const tokCo = `公开封存令P${i + 1}`;
        registerHook(baseFloor + 16, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_tom_co_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [npcA, npcB] },
                facts: [{ id: fCo, content: `${npcA}与${npcB}当众在档案馆大厅签署了${tokCo}。`, entities: [npcA, npcB, tokCo], keywords: [tokCo] }],
                epistemicGrants: [
                    { npcId: npcA, factId: fCo, sourceType: 'ACTOR' },
                    { npcId: npcB, factId: fCo, sourceType: 'WITNESS' }
                ]
            }, ingestOpts);
        });
        groundTruth.theoryOfMind.push({
            subType: 'co_present_public',
            npcId: npcA,
            otherNpc: npcB,
            factId: fCo,
            currentMsgId: queryFloor,
            presentNpcs: [npcA, npcB],
            recentText: `关于档案馆大厅的${tokCo}，手续已经办完了吧？`,
            mustRecall: [fCo],
            mustNotRecall: [],
            expectAwareOther: true,
            expectedRelation: 'co_present'
        });

        // 9d: 反例 — A 与 B 同场，但该事实为细微+唇语专属，或 B 私下从第三人 C 得知，A 绝不可被告知"B 也知道"
        const fNeg = `tom_neg_${i}`;
        const tokNeg = `暗格密码N${i + 1}`;
        registerHook(baseFloor + 20, async (f) => {
            await graph.ingestEvent({
                event: { id: `ev_tom_neg_${i}`, messageId: f, timestamp: storyTimeForFloor(f), participants: [npcA, npcC] },
                facts: [{
                    id: fNeg,
                    content: `${npcA}在密室里告诉${npcC}，真正的保险暗格是${tokNeg}。`,
                    entities: [npcA, npcC, tokNeg],
                    keywords: [tokNeg],
                    isSecret: true
                }],
                epistemicGrants: [
                    { npcId: npcA, factId: fNeg, sourceType: 'ACTOR' },
                    { npcId: npcC, factId: fNeg, sourceType: 'WITNESS' }
                ]
            }, ingestOpts);
        });
        registerHook(baseFloor + 24, async (f) => {
            // 沈星私下转告了白霜（陆离不知情），所以陆离面对白霜时绝不可获得"白霜也知道"的标注！
            graph.propagateFact({ fromNpcId: npcC, toNpcId: npcB, factId: fNeg, learnedAtMsg: f });
        });
        groundTruth.theoryOfMind.push({
            subType: 'hidden_third_party_chain',
            npcId: npcA,
            otherNpc: npcB,
            factId: fNeg,
            currentMsgId: queryFloor,
            presentNpcs: [npcA, npcB],
            recentText: `我现在要检查${tokNeg}，得小心别让人察觉。`,
            mustRecall: [fNeg],
            mustNotRecall: [],
            expectAwareOther: false,
            expectedRelation: null
        });
    }

    // 逐楼推进 0..1499：先执行本楼埋点钩子，再按节奏填充日常长篇事件（形成 ~5500 条事实的真实长篇密度）
    for (let floor = 0; floor < totalFloors; floor++) {
        const hooks = floorHooks.get(floor);
        if (hooks) {
            for (const fn of hooks) await fn(floor);
        }

        // 每楼生成 2~4 条日常推进事实，构成真实的长篇背景规模
        const count = 2 + (floor % 3 === 0 ? 1 : 0) + (floor % 7 === 0 ? 1 : 0);
        const actor = pick(rng, mainIds);
        const present = [actor, ...pickDistinct(rng, mainIds, 1 + Math.floor(rng() * 2), new Set([actor]))];
        const minor = rng() < 0.35 ? pick(rng, MINOR_NPCS) : null;
        if (minor) present.push(minor);
        const loc = pick(rng, LOCATIONS);
        const ts = storyTimeForFloor(floor);
        const facts = [];
        const grants = [];
        for (let k = 0; k < count; k++) {
            const fid = `bg_${floor}_${k}`;
            const item = pick(rng, ITEMS);
            const act = pick(rng, DAILY_ACTIONS);
            const subject = present[k % present.length];
            facts.push({
                id: fid,
                content: `${ts}，${subject}在${loc}${act}，顺手清点了桌边的${item}。`,
                entities: [subject, loc, item],
                keywords: [loc, item]
            });
            grants.push({ npcId: subject, factId: fid, sourceType: 'ACTOR' });
            for (const p of present) {
                if (p === subject) continue;
                grants.push({ npcId: p, factId: fid, sourceType: 'WITNESS' });
            }
        }
        await graph.ingestEvent({
            event: { id: `ev_bg_${floor}`, messageId: floor, timestamp: ts, participants: present },
            facts,
            epistemicGrants: grants
        }, ingestOpts);
    }

    // 如果当前图谱支持 recallLog（阶段 2+），把模拟的中期回顾记录写入对应楼层
    if (typeof graph.recordRecallUsage === 'function') {
        for (const item of groundTruth.simulatedRecalls) {
            for (const mf of item.floors) {
                graph.recordRecallUsage(mf, item.npcId, [item.factId]);
            }
        }
    }

    if (usePseudoVectors && typeof graph.ensureDistortedEmbeddings === 'function') {
        await graph.ensureDistortedEmbeddings();
    }

    return { graph, embedder, groundTruth };
}
