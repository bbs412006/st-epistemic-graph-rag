// Haro runtime · Import, export and sample data.
import { graph } from './runtime_session.js';
import { exportGraphJson as exportGraphJsonImpl, importGraphJson as importGraphJsonImpl } from './graph_io.js';
import { getSettings } from './runtime_config.js';
import { reconcileAttributionInChat } from './branch_sync.js';
import { getContext } from '../../../extensions.js';

/* ---------------------------- 测试场景 ---------------------------- */
export async function seedMvpWarehouseScenario(targetGraph = graph) {
    targetGraph.ensureNpc('小王');
    targetGraph.ensureNpc('小李');
    targetGraph.ensureNpc('小张');

    await targetGraph.ingestEvent({
        event: {
            id: 'evt_warehouse_key',
            messageId: 2,
            timestamp: 'Day 1 15:00',
            location: '仓库',
            participants: ['小王', '小李'],
            summary: '小王在仓库第三排木箱下藏了一把青铜钥匙，被门外的小李亲眼目击。'
        },
        facts: [
            { id: 'fact_visit_warehouse', content: '小王在 Day 1 下午去过仓库。', entities: ['小王', '仓库'], keywords: ['小王', '仓库', '下午', '去过'] },
            { id: 'fact_hide_key', content: '小王在仓库第三排木箱底下藏了一把青铜钥匙。', entities: ['小王', '仓库', '青铜钥匙', '木箱'], keywords: ['小王', '仓库', '钥匙', '青铜钥匙', '木箱', '藏'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '小王', factId: 'fact_visit_warehouse', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 1.0 },
            { npcId: '小王', factId: 'fact_hide_key', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 1.0 },
            { npcId: '小李', factId: 'fact_visit_warehouse', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 0.98 },
            { npcId: '小李', factId: 'fact_hide_key', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 0.98 }
        ]
    });

    targetGraph.messagePresence.set(4, new Set(['小李', '小张']));
    targetGraph.propagateFact({
        fromNpcId: '小李',
        toNpcId: '小张',
        factId: 'fact_visit_warehouse',
        learnedAtMsg: 4,
        confidence: 0.85,
        partialOrDistortedText: '听小李说，小王今天下午鬼鬼祟祟地去过一趟仓库。'
    });
}

/* ---------------------------- 导入导出 ---------------------------- */
export async function importGraphJson(text, targetGraph = graph) {
    const result = await importGraphJsonImpl(text, targetGraph);
    if (targetGraph === graph && getSettings().enabled) reconcileAttributionInChat(getContext());
    return result;
}

export function exportGraphJson(options = {}) {
    return exportGraphJsonImpl(graph, options);
}
