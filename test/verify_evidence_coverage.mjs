// Supplement the legacy multi-hop metric (which allows extra neighbours).
// Measure primary hits, all-required hits per question and actual prompt inclusion.
// Usage: node test/verify_evidence_coverage.mjs 20261209 20261210
import assert from 'node:assert/strict';
import { generateSyntheticLongStory, DEFAULT_EVAL_SEED } from './recall_eval/story_generator.mjs';
import { buildEvalQueries } from './recall_eval/queries.mjs';

const seeds = process.argv.slice(2).map(Number);
if (!seeds.length) seeds.push(DEFAULT_EVAL_SEED);
const rows = [];
for (const seed of seeds) {
    assert.ok(Number.isSafeInteger(seed));
    for (const vectors of [false, true]) {
        const {graph, groundTruth} = await generateSyntheticLongStory({seed, totalFloors: 1500, usePseudoVectors: vectors});
        const groups = new Map();
        for (const q of buildEvalQueries(groundTruth)) {
            if (!['long_range', 'multi_hop'].includes(q.category)) continue;
            const result = await graph.retrieveContextForNpc({
                npcId: q.npcId, queryText: q.recentText, currentMsgId: q.currentMsgId,
                queryContext: {presentNpcs:q.presentNpcs}, topK:8,
            });
            const primary = result.activeFacts.filter(f => !f.isHopExpanded);
            assert.ok(result.activeFacts.filter(f => !f.isCore).length <= 8);
            const prompt = graph.buildEpistemicPrompt({npcId:q.npcId, ...result, maxPromptChars:3200});
            const contains = id => primary.some(f => f.factId === id);
            const placed = id => prompt.includes('id=' + graph.facts.get(id).shortId + ']');
            const row = groups.get(q.category) || {
                seed, mode: vectors ? 'vector' : 'lexical', category: q.category,
                questions: 0, required: 0, primary: 0, complete: 0, expanded: 0,
                prompt: 0, promptComplete: 0, failures: [],
            };
            groups.set(q.category, row);
            row.questions++;
            row.required += q.mustRecall.length;
            row.primary += q.mustRecall.filter(contains).length;
            row.complete += Number(q.mustRecall.every(contains));
            row.expanded += q.mustRecall.filter(id => result.activeFacts.some(f => f.factId === id)).length;
            row.prompt += q.mustRecall.filter(placed).length;
            row.promptComplete += Number(q.mustRecall.every(placed));
            if (!q.mustRecall.every(id => contains(id) && placed(id))) row.failures.push(q.id);
        }
        rows.push(...groups.values());
    }
}
console.log(JSON.stringify(rows, null, 2));
// Pin the original deterministic corpus. Other seeds are for measurement.
if (!process.argv.slice(2).length) {
    assert.equal(rows.length, 4);
    for (const row of rows) {
        assert.equal(row.required, row.category === 'long_range' ? 70 : 100);
        assert.deepEqual(row.failures, [], row.mode + ' / ' + row.category);
    }
}
