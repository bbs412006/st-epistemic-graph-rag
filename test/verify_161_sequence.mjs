// Replay dated manual accounts against an independent, flat ledger. Each
// operation is deterministic so a failure identifies a reproducible prefix.
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

const people = ['安然', '李悠', '陆锦'];
const facts = ['信封', '寄件人', '路标'];
const runs = 12, steps = 80, maxFloor = 16;
let checks = 0, writes = 0, lapses = 0, deletes = 0, rollbacks = 0, reloads = 0, merges = 0;
for (let seed = 1; seed <= runs; seed++) {
    let rng = seed;
    const draw = n => {
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
        return Math.floor(n * rng / 4294967296);
    };
    let g = new LongTermEpistemicGraph(), ledger = [];
    await g.ingestEvent({
        event:{id:'start',messageId:1,participants:people},
        facts:facts.map(id => ({id, content:id + '的绝密答案', isSecret:true}))
    });
    const expected = (npc, id, floor) => ledger.filter(r => r.npc===npc && r.id===id && r.floor<=floor)
        .sort((a,b) => a.floor-b.floor).at(-1)?.text ?? null;
    const put = (npc,id,floor,text) => {
        assert.ok(g.grantManualKnowledge(npc,id,{learnedAtMsg:floor,distortedContent:text,sourceType:'HEARSAY'}));
        ledger.push({npc,id,floor,text});
    };
    // Keep the first testimony as an anchor. All subsequent floors are mutable.
    for (const npc of people) for (const id of facts) put(npc,id,1,npc + '最初的' + id);
    for (let step=1;step<=steps;step++) {
        const npc=people[draw(3)], id=facts[draw(3)], floor=2+draw(maxFloor-1);
        const op = draw(10);
        if (op < 4) {
            put(npc,id,floor,npc+id+'新证词'+step);
            writes++;
        } else if (op < 6) {
            const known = !!expected(npc,id,floor);
            assert.equal(g.forgetKnowledge(npc,id,floor),known);
            if (known) ledger.push({npc,id,floor,text:null});
            lapses++;
        } else if (op < 8) {
            ledger = ledger.filter(row=>row.floor!==floor);
            if (op === 6) {
                g.shiftFloorsAfterDelete(floor);
                for (const row of ledger) if (row.floor > floor) row.floor--;
                deletes++;
            } else {
                g.rollbackFloor(floor);
                rollbacks++;
            }
        } else {
            const next = new LongTermEpistemicGraph();
            if (op === 8) {
                next.deserialize(JSON.parse(JSON.stringify(g.serialize())));
                reloads++;
            } else {
                const saved = exportGraphJson(g);
                for (let i=0;i<2;i++) assert.deepEqual((await importGraphJson(saved,next)).warnings,[]);
                for (const p of people) for (const f of facts) {
                    assert.equal(next.knowledgeHistory(p,f).length,g.knowledgeHistory(p,f).length);
                }
                merges++;
            }
            g=next;
        }
        for (const at of new Set([floor-1,floor,maxFloor,draw(maxFloor+1)])) {
            const view=g.knowledgeView({maxFloor,asOf:at});
            for (const p of people) for (const f of facts) {
                const why = JSON.stringify({seed,step,at,p,f});
                const want=expected(p,f,at);
                const edge=g.knowledgeAt(p,f,at);
                const cell=view.inspect(p,f)?.cell;
                assert.equal(edge ? edge.distortedContent : null,want,why);
                assert.equal(cell && !cell.forgotten ? cell.distortedContent : null,want,why);
                checks++;
            }
        }
        if (step%10===0) {
            const request={npcId:npc,queryText:id,currentMsgId:floor};
            const recalled=await g.retrieveContextForNpc(request);
            for (const row of recalled.activeFacts) assert.equal(row.effectiveText, expected(npc,row.factId,floor));
            const prompt=g.buildEpistemicPrompt({...request,...recalled,queryContext:request});
            assert.doesNotMatch(prompt,/绝密答案/);
        }
    }
}
console.log('[PASS] Dated evidence ledger', JSON.stringify({runs,steps,checks,writes,lapses,deletes,rollbacks,reloads,merges}));
