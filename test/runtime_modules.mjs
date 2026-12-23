// VM fixtures strip static imports from the host adapter. Load the same pure modules as the extension.
export * from '../task_scheduler.js';
export * from '../turn_identity.js';
export * from '../graph_ingest.js';
export * from '../recall_pipeline.js';
export * from '../judge_tasks.js';
export * from '../recall_reranker.js';
export {characterSheet} from '../character_sheet.js';
export {identityTimeline} from '../character_identity.js';
export {applyStoryBeliefs} from '../perspective_beliefs.js';
export {applyNpcRelations} from '../role_turn.js';
export * from '../profile_review.js';
export {collectCharacterLoreEntries,matchLoreEntriesForNpc,localBackfillProfile,profileSettingSources,extractLocalLoreSeed} from '../lore_profile_sync.js';
export {GROUP_TERMS,isGenericTitleAlias} from '../graph_primitives.js';
export {reconcileRejectedPairs} from '../floor_evidence.js';
export {currentRelations} from '../persona_link.js';
export {buildInlineConsolidationPrompt} from '../episode_consolidation.js';
export {quoteMatches} from '../backfill_evidence.js';
export * from '../prompt_registry.js';

