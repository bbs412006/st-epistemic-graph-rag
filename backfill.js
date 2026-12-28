// Public compatibility surface for existing extensions and pre-2.5 imports.
// Production modules depend on the owning files directly. Keep private helpers private.
export * from './transam_bridge.js';
export { normalizeQuoteText, findQuoteSpan, includesQuote } from './quote_match.js';
export { reviewTurn } from './turn_review.js';
export { splitTurnSources, mergeTurnResponses } from './turn_chunks.js';
export { repairTurnReferences, turnContinuityHint } from './turn_local.js';
export { applyTurnPatch } from './turn_patch.js';
export { focusFollowups } from './followup_focus.js';
export { followupSources, followupScope, stageFollowups } from './followup_review.js';
export { ownedLegacyBook, legacyFollowups } from './followup_legacy.js';
export { applyCommitmentChanges } from './commitment_extraction.js';
export { hasManualHideMark, isAutoArchivedRow, isReadableChatRow, missingFoldedOriginal, rowData, floorStamp, summaryBook } from './floor_source.js';
export { NARRATIVE_STRIP_RE, QUERY_NOISE_TAG_RE, DEFAULT_BACKFILL_STORY_FILTER, DEFAULT_ASSISTANT_NOISE_TAGS,
    readTransAmCalendar, commitmentAnchor, normalizeBackfillStoryFilter, compileBackfillStoryFilter,
    extractQueryFloorText, describeAssistantStoryBody, visibleGraphMarkup, extractAssistantStoryText } from './story_filter.js';
export { sanitizeJsonStringControls, repairUnescapedInnerQuotes, stripJsonComments, tryParseJson,
    formatRawOutputPreview, detectRefusalText, encodeUnicodeEscapes, buildEscapedBackfillPrompt,
    extractJsonPayload, extractLastJsonPayload } from './model_json.js';
export { bookSources } from './archive_sources.js';
export { formatBackfillSkipSummary, formatEmptySmartBackfillMessage, planSources, previewBackfillFloor,
    backfillAttemptId, resolveBackfillUnit } from './backfill_sources.js';
export { estimateBackfillTokens, resolveBackfillBudget, estimateBatchTokens, nextBatch } from './backfill_budget.js';
export { factRankingRule, extractionRules, calendarExtractionRules, backfillTrackingHint } from './extraction_rules.js';
export { rawPartProse, archiveEvidenceLocator, backfillPersonaHint, supportedPersonaGrant, npcGrantVerifier,
    explicitlyUnheard } from './backfill_evidence.js';
export { decodeBatch } from './backfill_decode.js';
export { shareBackfillFact, mergeBackfillItem, applyBackfillPersonaGrants, applyBackfillCommitments } from './backfill_merge.js';
export { confirmedCandidate, buildFloorCoverageIndex, completeBackfillUnit, settledUnit, backfillUnitStatus,
    reviewRealtime, effectiveRealtimeFloors, updateCoverage, replyStatus, floorStatusLists } from './floor_coverage.js';
export { assessTransamSourceCoverage, assessFloorsRealtimeCoverage, planTransamGapSources, openGraphThreads,
    inspectTransamArchive, acceptTransamArchiveGaps } from './archive_coverage.js';
export { outgoingText, isTransAmAuxiliaryMessage, replaceOutgoingText } from './outgoing_text.js';
export { filterConvertedArchive } from './archive_delivery.js';
