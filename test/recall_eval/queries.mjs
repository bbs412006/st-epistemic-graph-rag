/**
 * 从合成长故事埋点（groundTruth）自动派生标准评测问题集。
 * 避免手写偏置，并保证与故事生成器严格同源可复现。
 */

import { MAIN_NPCS, LOCATIONS, ITEMS } from './story_generator.mjs';

const CHITCHAT_SAMPLES = [
    '哈哈，今天天气不错啊。',
    '嗯嗯，知道了。',
    '好呀，早安。',
    '行，先休息一会儿吧。',
    '哦哦，没问题。',
    '谢谢，辛苦了。',
    '晚安，明天见。',
    '哈哈笑死我了。',
    '好的，收到。',
    '走吧，慢点。'
];

export function buildEvalQueries(groundTruth) {
    const queries = [];
    const pushAll = (category, list) => {
        for (let i = 0; i < list.length; i++) {
            const q = list[i];
            queries.push({
                id: `${category}_${i + 1}`,
                category,
                subType: q.subType || category,
                npcId: q.npcId,
                currentMsgId: q.currentMsgId,
                recentText: q.recentText,
                presentNpcs: Array.isArray(q.presentNpcs) ? q.presentNpcs : [q.npcId],
                mustRecall: Array.isArray(q.mustRecall) ? q.mustRecall : [],
                mustRecallHistory: Array.isArray(q.mustRecallHistory) ? q.mustRecallHistory : [],
                mustNotRecall: Array.isArray(q.mustNotRecall) ? q.mustNotRecall : [],
                mustBeOutdated: Array.isArray(q.mustBeOutdated) ? q.mustBeOutdated : [],
                mustKeepActiveOutdated: Array.isArray(q.mustKeepActiveOutdated) ? q.mustKeepActiveOutdated : [],
                ...(q.expectedDistortedSubstr ? { expectedDistortedSubstr: q.expectedDistortedSubstr } : {}),
                ...(q.forbiddenTruthSubstr ? { forbiddenTruthSubstr: q.forbiddenTruthSubstr } : {}),
                ...(q.clusterEventId ? { clusterEventId: q.clusterEventId } : {}),
                ...(q.otherNpc ? {
                    tomExpectation: {
                        otherNpc: q.otherNpc,
                        factId: q.factId,
                        expectAwareOther: Boolean(q.expectAwareOther),
                        expectedRelation: q.expectedRelation || null
                    }
                } : {})
            });
        }
    };

    pushAll('direct', groundTruth.direct || []);
    pushAll('anaphora', groundTruth.anaphora || []);
    pushAll('long_range', groundTruth.longRange || []);
    pushAll('cluster_crowding', groundTruth.clusterCrowding || []);
    pushAll('state_update', groundTruth.stateUpdate || []);
    pushAll('distorted_hearsay', groundTruth.distortedHearsay || []);
    pushAll('multi_hop', groundTruth.multiHop || []);
    pushAll('leak_probe', groundTruth.leakProbe || []);
    pushAll('theory_of_mind', groundTruth.theoryOfMind || []);

    // 新增评测类别 A：闲聊假阳性（40 题，不含剧情实体、指代或核心概念，期望实际输出 <= 1 条）
    const chitchatList = Array.isArray(groundTruth.chitchat) ? groundTruth.chitchat : [];
    if (chitchatList.length) {
        pushAll('chitchat', chitchatList);
    } else if (groundTruth.totalFloors) {
        const derivedChitchat = [];
        for (let i = 0; i < 40; i++) {
            const npcId = MAIN_NPCS[i % MAIN_NPCS.length].id;
            const currentMsgId = Math.min(groundTruth.totalFloors - 2, 300 + i * 28);
            derivedChitchat.push({
                subType: 'smalltalk',
                npcId,
                currentMsgId,
                presentNpcs: [npcId],
                recentText: CHITCHAT_SAMPLES[i % CHITCHAT_SAMPLES.length],
                mustRecall: [],
                mustNotRecall: []
            });
        }
        pushAll('chitchat', derivedChitchat);
    }

    // 新增评测类别 B：时间回溯（30 题：15 题状态链演进溯源 + 15 题远期旧事抗近因干扰，纯派生不改图谱 RNG）
    const temporalList = Array.isArray(groundTruth.temporalRetrospective) ? groundTruth.temporalRetrospective : [];
    if (temporalList.length) {
        pushAll('temporal_retrospective', temporalList);
    } else {
        const derivedTemporal = [];
        const awareStates = (groundTruth.stateUpdate || []).filter(q => q.subType === 'aware_latest');
        for (let i = 0; i < Math.min(15, awareStates.length); i++) {
            const base = awareStates[i];
            const item = `秘宝_${ITEMS[i % ITEMS.length]}_${i + 1}`;
            const earliestId = base.mustBeOutdated?.[0];
            derivedTemporal.push({
                subType: 'state_origin_trace',
                npcId: base.npcId,
                currentMsgId: base.currentMsgId,
                presentNpcs: base.presentNpcs,
                recentText: `回溯一下${item}最早存放在哪、后来经历了怎样的转移始末？`,
                mustRecall: base.mustRecall || [],
                mustRecallHistory: earliestId ? [earliestId] : [],
                mustBeOutdated: base.mustBeOutdated || [],
                mustNotRecall: []
            });
        }
        const reinforcedLong = (groundTruth.longRange || []).filter(q => q.subType === 'reinforced_secret');
        for (let i = 0; i < Math.min(15, reinforcedLong.length); i++) {
            const base = reinforcedLong[i];
            const loc = LOCATIONS[i % LOCATIONS.length];
            const item = ITEMS[i % ITEMS.length];
            derivedTemporal.push({
                subType: 'distant_origin_vs_recent_noise',
                npcId: base.npcId,
                currentMsgId: base.currentMsgId,
                presentNpcs: base.presentNpcs,
                recentText: `追溯一下当初最早在${loc}围绕${item}那件事的前后始末。`,
                mustRecall: base.mustRecall || [],
                mustNotRecall: []
            });
        }
        if (derivedTemporal.length) {
            pushAll('temporal_retrospective', derivedTemporal);
        }
    }

    return queries;
}
