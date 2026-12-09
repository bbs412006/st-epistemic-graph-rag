/**
 * 从合成长故事埋点（groundTruth）自动派生标准评测问题集。
 * 避免手写偏置，并保证与故事生成器严格同源可复现。
 */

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

    return queries;
}
