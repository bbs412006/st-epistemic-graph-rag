// Run against an optional second checkout with HARO_COMPARE_DIR. Both runs use
// the same fixed queries and simulated vectors. Neither run touches a chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { buildEvalQueries } from './recall_eval/queries.mjs';
import { generateSyntheticLongStory, DEFAULT_EVAL_SEED } from './recall_eval/story_generator.mjs';

const limits = [800,900,1000,1200,3200];
async function measure(generate, seed) {
    const { graph, groundTruth } = await generate({ seed, totalFloors:1500, usePseudoVectors:true });
    const stats = {};
    for (const q of buildEvalQueries(groundTruth)) {
        if (!['cluster_crowding','long_range'].includes(q.category)) continue;
        const { npcId, currentMsgId, presentNpcs, recentText:queryText } = q;
        const row = stats[q.category] ??= {count:0,found:0,complete:limits.map(()=>0),empty:limits.map(()=>0)};
        const result = await graph.retrieveContextForNpc({npcId, queryText, currentMsgId, topK:8, queryContext:{presentNpcs}});
        row.count++;
        if (q.mustRecall.every(id=>result.activeFacts.some(r=>r.factId===id))) row.found++;
        for (const [i,maxPromptChars] of limits.entries()) {
            const sent = [];
            const text = graph.buildEpistemicPrompt({npcId, queryText, ...result, maxPromptChars, outEmittedFacts:sent,
                queryContext:{currentMsgId,presentNpcs}});
            assert.ok(text.length<=maxPromptChars);
            const ids = new Set(sent.map(item=>item.factId));
            assert.equal(ids.size,sent.length);
            if (q.mustRecall.every(id=>ids.has(id))) row.complete[i]++;
            if (!q.mustRecall.some(id=>ids.has(id))) row.empty[i]++;
        }
    }
    console.log(JSON.stringify({seed, facts:graph.facts.size, limits, stats}));
    return stats;
}

test('长篇对照同时核对候选与预算内实际入选，覆盖远期找回和同事件拥挤',async()=>{
    const compare = process.env.HARO_COMPARE_DIR;
    const before = compare && await import(pathToFileURL(resolve(compare,'test/recall_eval/story_generator.mjs')));
    for (const seed of [DEFAULT_EVAL_SEED,20270621]) {
        const previous = before && await measure(before.generateSyntheticLongStory,seed);
        const stats = await measure(generateSyntheticLongStory, seed);
        assert.equal(stats.cluster_crowding.count,60);
        assert.equal(stats.long_range.count,70);
        for (const [category,row] of Object.entries(stats)) {
            assert.equal(row.found,row.count);
            for (const [i,complete] of row.complete.entries()) {
                assert.equal(row.empty[i],0);
                assert.equal(complete,row.count,category+' / '+limits[i]);
                if (previous) assert.ok(complete>=previous[category].complete[i]);
            }
        }
    }
});
