// Declarative L5 Evidence structured machine-code classifier.
// Pure leaf module shared across live, silent, backfill, and audit pipelines.

export const EVIDENCE_CODES = Object.freeze({
    OK: 'OK',
    INVALID_QUOTE_TYPE: 'INVALID_QUOTE_TYPE',
    QUOTE_NOT_FOUND: 'QUOTE_NOT_FOUND',
    DIALOGUE_MENTION_ONLY: 'DIALOGUE_MENTION_ONLY',
    WITNESS_BLOCKED_OR_LATE: 'WITNESS_BLOCKED_OR_LATE',
    SUBJECT_MISSING: 'SUBJECT_MISSING',
    HEARSAY_INCOMPLETE: 'HEARSAY_INCOMPLETE',
    HEARSAY_REVERSED: 'HEARSAY_REVERSED',
    INFERENCE_MISSING: 'INFERENCE_MISSING',
    DIRECT_VERSION_UNSUPPORTED: 'DIRECT_VERSION_UNSUPPORTED',
    WITNESS_MISSING_IN_PROSE: 'WITNESS_MISSING_IN_PROSE',
    ACTOR_MISSING_IN_PROSE: 'ACTOR_MISSING_IN_PROSE',
    NON_LITERAL_WITNESS_CONTEXT: 'NON_LITERAL_WITNESS_CONTEXT',
    WITNESS_INCOMPLETE_FACT: 'WITNESS_INCOMPLETE_FACT',
    HANDOVER_REFUSED: 'HANDOVER_REFUSED',
    CONTAINER_CONCEALED: 'CONTAINER_CONCEALED',
    OTHER_HIDDEN_ACTION: 'OTHER_HIDDEN_ACTION',
    OBSERVATION_NOT_ACTION: 'OBSERVATION_NOT_ACTION',
    MISSING_NOTICED_CUE: 'MISSING_NOTICED_CUE',
    SECRET_TOPIC_MISMATCH: 'SECRET_TOPIC_MISMATCH',
    PRESENCE_ONLY: 'PRESENCE_ONLY',
    CONTRADICTED: 'CONTRADICTED',
    OTHER_REJECTED: 'OTHER_REJECTED',
});

const REASON_TO_CODE = new Map([
    ['', EVIDENCE_CODES.OK],
    ['引文格式无效', EVIDENCE_CODES.INVALID_QUOTE_TYPE],
    ['本段正文没有这句引文', EVIDENCE_CODES.QUOTE_NOT_FOUND],
    ['仅在对白中提及，无法证实目击', EVIDENCE_CODES.DIALOGUE_MENTION_ONLY],
    ['事件发生时未能目击', EVIDENCE_CODES.WITNESS_BLOCKED_OR_LATE],
    ['引文未包含获知者', EVIDENCE_CODES.SUBJECT_MISSING],
    ['引文缺少传话者或实际听到的内容', EVIDENCE_CODES.HEARSAY_INCOMPLETE],
    ['引文中的传话方向相反', EVIDENCE_CODES.HEARSAY_REVERSED],
    ['引文缺少角色实际推断的内容', EVIDENCE_CODES.INFERENCE_MISSING],
    ['直接获知的版本须有原句', EVIDENCE_CODES.DIRECT_VERSION_UNSUPPORTED],
    ['未在原文找到该行为的目击者', EVIDENCE_CODES.WITNESS_MISSING_IN_PROSE],
    ['未在原文找到该行为的亲历者', EVIDENCE_CODES.ACTOR_MISSING_IN_PROSE],
    ['引文位于对话或非实述语境', EVIDENCE_CODES.NON_LITERAL_WITNESS_CONTEXT],
    ['目击原句未证实完整事实', EVIDENCE_CODES.WITNESS_INCOMPLETE_FACT],
    ['原文明确拒收，不能记为已收到', EVIDENCE_CODES.HANDOVER_REFUSED],
    ['收到容器不能证明知道隐藏内容', EVIDENCE_CODES.CONTAINER_CONCEALED],
    ['不能把他人隐藏的动作记作本人亲历', EVIDENCE_CODES.OTHER_HIDDEN_ACTION],
    ['原文未证实本人获知容器内的物件', EVIDENCE_CODES.CONTAINER_CONCEALED],
    ['不能据观察线索认定本人做过此事', EVIDENCE_CODES.OBSERVATION_NOT_ACTION],
    ['引文缺少观察线索', EVIDENCE_CODES.MISSING_NOTICED_CUE],
    ['引文没有对应的秘密', EVIDENCE_CODES.SECRET_TOPIC_MISMATCH],
    ['仅在场不能证明亲历或目击', EVIDENCE_CODES.PRESENCE_ONLY],
    ['正文与获知方式冲突', EVIDENCE_CODES.CONTRADICTED],
]);

export const DEFECT_GRANT_REASONS = new Set([
    '引用的事实未通过核验或编号不存在',
    '未识别获知角色',
    '缺少授权引文',
    '引文格式无效',
    '本段正文没有这句引文',
    '不支持的获知方式',
    '未找到传话者',
    '实际听闻内容缺失或与引文不符',
    '缺少有效推断依据或引用自身',
    '不在经原文核验的参与者名单中',
]);

export function isDefectGrantReason(reason) {
    return DEFECT_GRANT_REASONS.has(typeof reason === 'string' ? reason : '');
}

export function classifyEvidenceDecision(reason, { tier = 'none', span = null } = {}) {
    const text = typeof reason === 'string' ? reason : '';
    const code = REASON_TO_CODE.get(text) || (text ? EVIDENCE_CODES.OTHER_REJECTED : EVIDENCE_CODES.OK);
    return {
        ok: code === EVIDENCE_CODES.OK,
        code,
        reason: text,
        tier,
        span: span ? { start: span.start, end: span.end ?? (span.start + (span.matched?.length || 0)), exact: Boolean(span.exact) } : null,
    };
}
