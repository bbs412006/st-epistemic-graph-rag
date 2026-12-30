import { fingerprint, isModernPreset as modernVersion, usesNativeDice as nativeVersion, usesScopedWorkflow, usesStratifiedGraph, usesTierSwitches } from './transam_patch_utils.js';

// Patch existing entries in place. The console compares the live
// row with its factory text on a tier change and saves differences as overrides.
const continuity = 'ta-character-continuity';
const history = 'ta-history-window';
const pool = 'ta-reaction-dice-pool';
const authority = "HARO KNOWLEDGE AUTHORITY: When [HARO CHARACTER KNOWLEDGE] is present in context, each character's known facts are strictly governed by it; omit unlisted private facts even if mentioned in global summaries.";
const scopedAuthority = 'HARO KNOWLEDGE AUTHORITY: Apply [HARO CHARACTER KNOWLEDGE] to its named recipients. It governs private recall over global summaries. Omission alone cannot erase direct experience.';

// Length and FNV-1a over the entire original entry (UTF-16, LF, without the
// optional stock P5 trailer). Leave even partially edited entries untouched.
const legacy = {
    [continuity]: { '1398:8b894f92': '4H', '4396:6b14b369': '4C', '4534:f427491c': '4A' },
    [history]: { '1653:91b5204b': '4H', '3234:ca34cab4': '4C', '2737:5c4ba1a3': '4A' },
};

// The 1.5.0.9 archive examples changed with its new story clock. Its
// continuity entries remain identical, while 4A is a separate archived preset.
const mainline = {
    [pool]: { '672:6804c215': '4H', '1249:c7e05ac2': '4C' },
    'ta-writing-brief': { '2285:785144ca': '4H' },
    'ta-cot-brief': { '2216:ee26b4df': 'shared' },
    [continuity]: { '1398:8b894f92': '4H', '4396:6b14b369': '4C' },
    [history]: { '1659:54bc9807': '4H', '3264:1eb66342': '4C' },
};

// 1.5.1.16+ uses its own blind draw. Keep its pool, wrapper and fallback
// instructions intact. 4N/HE now carry independent tier overrides.
const nativeMainline = {
    [continuity]: {...mainline[continuity], '4392:24044325':'4C'},
    [history]: {...mainline[history], '3279:89f2330c':'4C', '1646:e7748329':'4H-literal', '1779:e06e79f9':'4H-literal', '3465:99d2342a':'4C'},
    'ta-writing-brief': {'2275:605acb24':'4H', '2285:8e36f3a5':'4H'},
    'ta-cot-brief': {'2187:1be72d11':'shared', '2333:f9d90d32':'4N', '2341:73cf818':'shared', '2531:2a4d828d':'4N'},
};

// The host expands these four slots in the original turn. Keep the whole
// instruction inside the existing gate so the blind tool can replace it.
const singleDraw = `<ta_rule_reaction_dice_pool>
单次抽签。直接在本次回复内判定并写作。接当前分支末句与未完动作。角色卡、世界书、变量已有的判定、代价与成败锁定，不用其他选择抵消。续写不重抽，重生成或换页只判新分支尚未决定的事。
逐人筛选。依据角色卡、本人亲历与眼前证据。若有 HARO CHARACTER KNOWLEDGE，只用分给本人的记忆、单向关系和承诺。传闻只按听到的版本，猜测可促成试探。旁白、他人秘密和作者建议不能改变候选或权重。缺资料时不编动机。
只抽影响后续且有多种可行反应的分歧。先排除不知情或做不到的选项。按性格、动机、关系、承诺和代价定整数权重，总和100，降序连续覆盖01–100，同权保持原序。再查骰点，禁止据点数重排、改权或补选项。落实命中动作和直接后果。
R1–R3依因果顺序各判一个NPC分歧。仅抢话模式明确授权代写该决定时可用R4，半抢话与防抢话均留给玩家。只读下方骰池，各槽只用一次，不借位。骰点缺失、未展开或越界时按最合理反应写，不声称已抽。仅按简报规则交代判定。正文、存档与记忆不写骰点、权重或落选分支。
<ta_roll_pool>
R1={{roll 1d100}}
R2={{roll 1d100}}
R3={{roll 1d100}}
R4={{roll 1d100}}
</ta_roll_pool>
</ta_rule_reaction_dice_pool>`;

const perspective = [
    'Continue from the latest action or line on this branch. Carry movements forward without replay. Update only what changed.',
    'Each person acts on what they last learned, even if now outdated. Forgetting needs a story cause.',
    'Listeners weigh the source and hear only the version told. Repeated hearsay stays secondhand.',
    'In a shared scene, perception still depends on attention, sight and hearing. Match deductions to clues and skills. A pause may prompt a question, never pinpoint a secret.',
    'Narration, summaries, other viewpoints, OOC and unspoken thoughts grant no knowledge. Honor explicit card senses within limits. Avoid invented tells or lucky discoveries. Show memory through choices and speech.',
].join(' ');
const extended = [
    'Keep off-site events unknown to {{user}} until discovered or relayed. Mark that separation in the turn record when enabled.',
    'Characters may investigate or misread a clue through their own biases. Keep guesses tentative until verified.',
].join(' ');

function reviseContinuity(text, layout) {
    if (layout === '4H') {
        return text.replace(/Knowledge stays distinct: .*?(?=Carry promises,)/, perspective + ' ');
    }
    // The two longer editions each repeat the inference rule in a separate paragraph.
    return text.replace(/Distinguish fact, inference, rumor, and unknown; .*?(?=Explicitly carry forward relevant past interactions:|Relationship labels or affection scores do not replace event history:)/,
        perspective + ' ' + extended + ' ')
        .replace(/^(?:Knowledge and inference rest only|INFERENCE ENTROPY CAP & PLAUSIBLE MISINTERPRETATION:).*\n/m, '');
}

function reviseHistory(text) {
    // Preserve event provenance when the original floor leaves the recent window.
    return text.replace('older floors summarized beyond 5-floor window still keep card/UI payloads in full; 5-floor window untouched; ', '')
        .replace(/; note witnesses when knowledge scope affects play \(no invented witnesses\)\.|\. When character knowledge scope affects plot[^\n]*?(?= Record every relationship change)/,
            '. When relevant, note who noticed what, who told whom which version, and what remains uncertain. Never invent witnesses.')
        .replace('Record observable acts, leverage, and physical state strictly;',
            'For changes in location, possession or condition, preserve the resulting state and any action still in progress. Record observable acts and leverage;');
}

// The stock 4H maximum leaves only 11 characters. Use compact text here
// instead of adding another prompt. Keep the original panel and slot markers.
const compactCharacter = `<ta_rule_character_continuity>
接当前分支末句与动作，不越权替玩家决定。各人依最后所知行动，未听到更正时仍可沿用旧认知。遗忘须有因，用措辞与选择自然体现记忆。
同场也分视线、听距、注意与专长。亲耳听到转述只证实说过，可信度看来源。停顿仅供起疑，可循线试探、误判或查证。除卡设明确感官外，旁白、摘要、场外、他人视角及{{user}}未公开的心思、动机、计划、回忆和感受均不可知，不影响话题、反应，禁编破绽或巧合泄密。
各守身世、价值观、称呼、习惯、禁忌与口吻。性格、关系、心情分开，转变须有因。温情不抹缺点，勿编暗恋、创伤或动机洗白。分数不抹承诺、伤势、欺骗与修复的信任。强者登场不削弱他人家境、能力和地位。
待遇依本人门槛、分数和阶段。低好感沿用表层习惯，原有攻击性、刻薄或强势照旧。占有欲、危机干预、沉默暴怒等须深厚关系，阶段标签不越过低分。
</ta_rule_character_continuity>`;
const compactHistory = `<ta_rule_history_window>
Slot 5: <ta_record> after prose/side blocks.
每轮与连续性记录共用一份存档，150–300字，OOC省略。沿用故事历法记起止、地点，如“10月14日 14:00—14:20”。新设时标注“本轮补设时间基准”，不推算旧事日期。
据实记动作、结果、筹码、物品归属和身体状态。约定记日期、条件及进度。哈啰联动只记本楼变化，勿抄待办。提议未必接受，帮忙未必落实，计划不算结果。
必要时记谁看见什么、谁向谁说了哪个版本、谁缺席或在猜，勿编见证。记关系变化的事因与边界，符合相识时长、个人门槛、分数和阶段。缓和未必长久，勿把摩擦写成痴迷或复述规则。
内嵌<ta_user_record>仅记上条玩家输入的动作、话语、选择和限制，50–120字可延长。勿补心理或决定，AI扩写不入此项。无上条输入则省略。未摘要保留原文，不臆补。
</ta_rule_history_window>`;
// 2.1.1.0 removes leverage/accounting triggers and translates banter/metaphors into plain acts.
const compactHistoryLiteral = `<ta_rule_history_window>
Slot 5: <ta_record> after prose/side blocks.
每轮与连续性记录共用一份存档，150–300字，OOC省略。沿用故事历法记起止、地点，如“10月14日 14:00—14:20”。新设时标注“本轮补设时间基准”，不推算旧事日期。
直述实发动作、结果、口头理由、物品归属与身体状态，把玩笑与比喻落回实事，不加道德评注。约定记日期、条件及进度。哈啰联动只记本楼变化，勿抄待办。提议未必接受，帮忙未必落实，计划不算结果。
必要时记谁看见什么、谁向谁说了哪个版本、谁缺席或在猜，勿编见证。记关系变化的事因与边界，符合相识时长、个人门槛、分数和阶段。缓和未必长久，勿把摩擦写成痴迷或复述规则。
内嵌<ta_user_record>仅记上条玩家输入的动作、话语、选择和限制，50–120字可延长。勿补心理或决定，AI扩写不入此项。无上条输入则省略。未摘要保留原文，不臆补。
</ta_rule_history_window>`;

// Keep the shared 4H rule within 1559 characters. A single grants array
// carries both new observations and quoted retellings of older facts.
// Existing graph_op blocks in saved turns are still handled by the reader.
// Keep the previous factory text byte-stable for 1.5 imports. The 1.6
// console shares this one rule across 4H, HE, 4N and 4C.
function compactGraph(tiered,profileOnly=false) {
    const intro = tiered ? `Slot 8: <ta_graph_delta>仅一次纯JSON</ta_graph_delta>。storyTime照抄<ta_time>，无则略。OOC或续写不补时。
约定伏笔仅归哈啰。按各人所知回应强触发，勿强推履约或揭晓。
逐场核对正文至结尾，查物品易手、身份伤势、约定、泄密转述、关系及伏笔。小总结仅查漏。略过纯景物和重复动作。持续公共变化用完整原句填content。` : `Slot 8: <ta_graph_delta>更新后仅一次纯JSON</ta_graph_delta>。有<ta_time>则照抄，否则省略storyTime。OOC或续写不补时间。
约定伏笔仅归哈啰。正文按各人所知回应强触发，勿强推履约或揭晓。
逐场核对正文至结尾，查物品易手、身份伤势、约定、泄密转述、关系及伏笔。小总结仅查漏，据正文记谁如何获知。`;
    const evidence = tiered ? `选项、假设、提及、玩家未说出口的心声不入图或授权。传闻限所闻，转述旧事用原factId。在场不等于知情，排除否定、离场，勿虚构知情人。迹象隐情分记。
事实和知情均无新增才填noNewFacts:true、facts:[]、grants:[]，仍记在场和听者。` : `选项、假设、提及、玩家未说出口的心声不入图或授权。传闻限所闻，转述旧事用原factId。在场不等于知情，排除否定、离场。迹象隐情分记。
事实和知情均无新增才填noNewFacts:true、facts:[]、grants:[]，仍按实填 present 和 userPresent。`;
    return `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
${intro}
{"present":["在场NPC"],"trackedNpcs":["要角含提及"],"userPresent":["直接听到上条用户发言的NPC"],"storyTime":"","location":"","aliases":{"真名":["专属别名"]},"facts":[{"id":"按前缀","content":"原文事实短句","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"","factId":"","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"具名获知原句","sourceNpc":"转述者","distortedContent":"转述误信推断用本人版","noticedCue":"subtle必填","basisFactIds":["本人线索"]}]}
${evidence}
可附storyTime、anchor、requiresAbilities禁编、持久state{entity,field,value}、伏笔narrative{key:复用,status:open|progress|partial|resolved,importance:1–3}。主角用user。
${profileOnly ? '只给NPC授权。主角不建个人记忆，档案变化在facts附quote原句及state（原值含部位）。物名作entity，持有人、所有者、存放位置分记。主角独自履约附原句，knowers可空。' : 'personaGrants:[{"factId":"","sourceType":"","quote":"本轮正文含主角名或明确你/我的获知原句"}]只引事实勿另总结，旁白或userPresent不授权。'}
profilePatches:[{npc,role,appearance,status,publicTraits,privateTraits,quote}]
relations:[{from,to,"stance":"原文态度",trust,note:单向印象}]。from为user仅据上条用户本人对具名者明示，附"evidence":"原话"，禁据AI代写、选项或心理推断。
commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"沿用编号","content":"","knowers":["本次获知者"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","quote":"含人和事原句","factId":""}]。inform告知进展。重提、计划、到期不算履约或失约。
</ta_rule_haro_memory>`;
}

function previousScopedGraphRule() {
    return compactGraph(true,true)
        .replace('逐场核对正文至结尾，查物品易手、身份伤势、约定、泄密转述、关系及伏笔。小总结仅查漏。','逐场核对物品、身份伤势、约定、泄密转述、关系及伏笔。小总结仅查漏。')
        .replace('要角含提及','要角').replace('直接听到上条用户发言的NPC','听到上条用户发言者')
        .replace('具名获知原句','具名逐字原句')
        .replace('可附storyTime、anchor、requiresAbilities禁编、持久state{entity,field,value}、伏笔narrative{key:复用,status:open|progress|partial|resolved,importance:1–3}。主角用user。',
            '换藏须授本人ACTOR。anchor、requiresAbilities禁编。facts可附state{entity,field,value}、"narrative":{"key":"七号柜","status":"open","importance":2}，progress|partial|resolved沿用旧f号，禁顶层。主角用user。');
}

function previousP36GraphRule() {
    return `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8: <ta_graph_delta>一次纯JSON</ta_graph_delta>。storyTime照抄<ta_time>，缺则略。
约定伏笔仅归哈啰，勿强推。逐场核对，小总结仅查漏。略纯景物、重复动作。离场改present。持续公共变化用完整原句填content。
{"present":["在场者"],"trackedNpcs":["具名要角"],"userPresent":["上条用户发言听者"],"storyTime":"","location":"","aliases":{"真名":["专属别名"]},"facts":[{"id":"按前缀","content":"事实短句","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"","factId":"","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"具名逐字原句","sourceNpc":"转述者","distortedContent":"转述误信推断本人版","noticedCue":"subtle必填","basisFactIds":["本人线索"]}]}
选项、假设、仅提及、玩家心声不入图。转述限所闻，沿用factId。在场≠知情，勿虚构知情人。逐人核对交接，迹象隐情分记。身份揭晓独立记秘密事实，仅授获知者。面具、自述禁入aliases。
无新增才填noNewFacts:true及空facts、grants，仍记在场听者。
facts可选importance=milestone|high|normal|low，主次数组focalEntities、secondaryEntities取自entities，不授权。
换藏授本人ACTOR。anchor、requiresAbilities禁编。facts可附state{entity,field,value}、"narrative":{"key":"旧照","status":"open","importance":2}，progress|partial|resolved沿用旧f号，禁顶层。
仅授NPC。主角user改档案，附quote、state含部位。物名作entity，持有/所有/存放分记。独自履约附原句，knowers可空。
profilePatches:[{npc,role,appearance,status,publicTraits,privateTraits,quote}]
relations:[{from,to,stance,trust,note,evidence:本人原句,factId:可选}]。逐项照录。from为user仅据用户刚对具名者明示。
commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"沿用","content":"","knowers":["本次知情人"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","quote":"人事原句","factId":""}]。inform告知进展，重提/计划/到期≠履约或失约。
</ta_rule_haro_memory>`;
}

// P36 shares this Slot 8 contract across all four tiers. Only the normative
// fields are static; per-turn role states and optional beliefs stay dynamic.
export function scopedGraphRule() {
    return `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8: <ta_graph_delta>一次纯JSON</ta_graph_delta>。storyTime照抄<ta_time>，缺则略。
约定伏笔仅归哈啰，勿强推。逐场核对，小总结仅查漏。略纯景物、重复动作。离场改present。持续公共变化用完整原句填content。
{"present":["在场者"],"trackedNpcs":["具名要角"],"userPresent":["上条用户发言听者"],"storyTime":"","location":"","aliases":{"真名":["专属别名"]},"facts":[{"id":"按前缀","content":"事实短句","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"","factId":"","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"具名逐字原句","sourceNpc":"转述者","distortedContent":"转述误信推断本人版","noticedCue":"subtle必填","basisFactIds":["本人线索"]}]}
选项、假设、仅提及、玩家心声不入图。转述限所闻，沿用factId。在场≠知情，勿虚构知情人。逐人核对交接，迹象隐情分记。身份揭晓独立记秘密事实，仅授获知者。面具、自述禁入aliases。
无新增才填noNewFacts:true及空facts、grants，仍记在场听者。
facts可选importance=milestone|high|normal|low，主次数组focalEntities、secondaryEntities取自entities，不授权。
换藏授本人ACTOR。anchor、requiresAbilities禁编。facts可附state{entity,field,value}、"narrative":{"key":"旧照","status":"open","importance":2}，progress|partial|resolved沿用旧f号，禁顶层。
主角与NPC同等建图授权（可用真名或user），档案变化附quote、state含部位。物名作entity，持有/所有/存放分记。
profilePatches:[{npc,role,appearance,status,publicTraits,privateTraits,quote}]
relations:[{from,to,stance,trust,note,evidence:本人原句,factId:可选}]。逐项照录，主角亦同。
commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"沿用","content":"","knowers":["本次知情人"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","quote":"人事原句","factId":""}]。inform告知进展，重提/计划/到期≠履约或失约。
</ta_rule_haro_memory>`;
}

// Inline generation has no numbered evidence packet. Reserve sentence IDs
// for the plugin's later extraction calls and keep verbatim evidence here.
export function stratifiedGraphRule() {
    return `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8 仅输出一次<ta_graph_delta>纯JSON</ta_graph_delta>。storyTime照抄ta_time，缺则略。
逐场核到末句，小总结只查漏。只记影响后续的决定或约定、揭晓、易手、状态变化、关系转折、剧情推进。合并同事件过程，按知情拆开隐情迹象。例：拿信读信得知开会，只记通知与读者。
{"present":["结尾在场者"],"earlierPresent":["切场前在场者"],"trackedNpcs":["具名要角"],"userPresent":["上条发言听者"],"storyTime":"","location":"","aliases":{"真名":["通用别名"]},"facts":[{"id":"按前缀","category":"decision|reveal|transfer|state|relation|plot","content":"事实短句","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"真名","factId":"对应id","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"正文逐字原句"}]}
主角与NPC同等建图授权。旁白我、你、真名按视角识别，台词里的我归说话者。npcId 用真名，主角也可用 user。引文带姓名，原文只有代词时保留原称呼和相邻指代依据，禁止改写。
逐事给亲历双方和确有见闻者各写 grant。仅在场或被提及不授权，按事发时的视听范围核对。转述填 sourceNpc 和所闻 distortedContent，推断填 basisFactIds 和本人推测。隐蔽细节填 noticedCue。身份揭晓单记秘密，面具与互称禁入 aliases。
选项、假设、落选分支、玩家未说出口的心思不入图。无新增才填 noNewFacts:true 和空 facts、grants，仍记在场及听者。
facts 可附 importance=milestone|high|normal|low、focalEntities、secondaryEntities。持久变化附 state{entity,field,value} 和 quote，物品持有、所有、存放分记。伏笔附 narrative{key,status,importance}，状态 open|progress|partial|resolved，沿用旧编号。
profilePatches:[{npc,role,selfTitle,appearance,status,publicTraits,privateTraits,quote}]
relations:[{from,to,stance,trust,addressAs,note,evidence,factId}]。逐人单向照录。
commitments:[{action,id,content,knowers,withNpcs,triggerLocation,triggerTime,triggerItems,condition,quote,factId}]。action 取 add|progress|partial|reschedule|fulfill|cancel|breach|inform。更新沿用编号，提议、重提、到期不算履约。
</ta_rule_haro_memory>`;
}

export function reviseHaroRule(content, version = '1.5.0.4') {
    if (typeof content !== 'string' || version !== '1.5.0.4' && !modernVersion(version)) return content;
    const lf = content.replace(/\r\n/g, '\n');
    const signature = fingerprint(lf);
    // Only upgrade a recognized factory rule. Do not rewrite customized
    // content or silently migrate the previous 1.5 branch to a new contract.
    const tiered = usesTierSwitches(version);
    const stock = ['1544:4691383b', '1557:c49e980a', '1559:6760603d', '1559:b9a1ba78', '1559:f6d2c995'];
    // The scoped contract was introduced with TRANS-AM 1.6.0.18. Do not add this
    // fingerprint to stock: earlier releases use a different contract.
    const priorP36 = signature==='1550:ed717e1d' || signature==='1559:504a9c7c';
    const priorStratified = usesStratifiedGraph(version) && signature==='1553:30cfbe18';
    if (signature !== '2278:756defb0' && !(modernVersion(version) && stock.includes(signature)) && !priorStratified &&
        !(usesScopedWorkflow(version) && (priorP36 || [compactGraph(true),compactGraph(true,true),previousScopedGraphRule(),previousP36GraphRule(),scopedGraphRule()].includes(lf))) && !(tiered && lf === compactGraph(false))) return content;
    const next = usesStratifiedGraph(version) ? stratifiedGraphRule() : usesScopedWorkflow(version) ? scopedGraphRule() : modernVersion(version) ? compactGraph(tiered) : lf
        .replace(/4\. 严格知情授权：[^\n]+/, '4. 逐条授权：present 只说明在场，trackedNpcs 只供登记。只给确实亲历、看见、听见或有明确传递渠道的具名者 grants。可见迹象与隐情分开，看到手抖不代表知道原因。subtle:true 填实际察觉机会 noticedCue。INFERRED 用 basisFactIds 引用本人已有线索，保留不确定性。转述写 sourceNpc，distortedContent 只写听者收到的版本。玩家未说出口的内容不入图。')
        .replace(/5\. 状态演进与无事处理：[^\n]+/, '5. 物品易手、伤势变化等记录最新状态，有可核对的旧事实才填 supersedesFactId（如 f1）。重提约定不算履行。没有新事实时 facts 和 grants 为空数组，仍按实填 present 和 userPresent，别把被提及者算作在场。');
    return content.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next;
}

function reviseMainline(id, lf, layout, trailer) {
    if (layout === '4H-literal') return compactHistoryLiteral;
    if (layout === '4H') {
        if (id === history) return compactHistory;
        if (!trailer) return compactCharacter;
        const close = '</ta_rule_character_continuity>';
        return compactCharacter.replace(close, 'HARO KNOWLEDGE AUTHORITY: [HARO CHARACTER KNOWLEDGE] 私事按署名授权，优先于摘要，遗漏不抹去亲历。\n' + close);
    }
    if (id === continuity) {
        return reviseContinuity(lf, layout)
            .replace(authority, scopedAuthority)
            .replace('Repeated hearsay stays secondhand.', 'Hearing a claim establishes who said it. Repeated hearsay stays secondhand. Never let hidden facts steer topics or prompt invented reactions.')
            .replace('Carry movements forward without replay.', 'Carry movements forward within the active player authorship limits, stopping at any choice reserved for {{user}}.');
    }
    return followupHistory(reviseHistory(lf), layout)
        .replace(', fictional calendar or continuous story-day format', ' or fictional calendar')
        .replace('陈岚答应第2天15:00', '陈岚答应10月15日15:00')
        .replace('who told whom which version, and what remains uncertain.', 'who told whom which version, who missed the event and what remains uncertain.')
        .replace('not new story events.', 'excluding AI-expanded actions and dialogue.');
}

// Keep TRANS-AM's conditional active-ledger clauses for standalone use.
// Match the 4N/4C wording for the optional MVU tail position in 4H.
const followupTrailers = {
    [history]: { '430:1cb8344': '4H', '3292:34066951': '4C' },
    'ta-output-contract': { '2873:9c267379': '4H', '5092:32ea0d31': '4C', '2683:c73198c7': '4H', '5095:a943fd39': '4C' },
    'ta-4h-deep-execution': { '1550:d365b421': '4H', '1571:9ff0f613': '4H' },
    'ta-mvu-payload': { '1148:c0511f4b': '4H', '1073:89961520': '4H' },
};

// A short recap remains evidence of what happened on that floor. Repeating
// prior plans here can turn a reminder into a new event on later backfills.
function followupHistory(text, layout) {
    if (layout === '4H') return compactHistory;
    return text.replace('and unresolved matters that affect later events.', 'and their immediate consequences.')
        .replace(/Carry forward pending commitments .*?cancelled items\./,
            'With Haro, record only new commitments or clues and actual changes this turn. Never repeat a pending list. Otherwise keep relevant commitments current.');
}

function reviseHaroTrailers(text) {
    return text.replace('<!-- <tableEdit> -->, before <ta_resolve>); </ta_graph_delta>', '<!-- <tableEdit> -->); </ta_graph_delta>')
        .replace('Slot 8 tail tag (before <ta_resolve>); reserve', 'Slot 8 tail tag; reserve');
}

// Tier switches can recreate the trailers. The kernel also writes a separate
// instruction near the end of each normal or continued request. Match whole
// stock functions so edits elsewhere in either script remain untouched.
export function patchFollowupContract(source) {
    if (typeof source !== 'string') return source;
    const matches = source.match(/^function ensureHaroPromptTrailers\(presetObj\) \{[\s\S]*?\n\}|^    function buildNearFieldFormatAnchor\([^\r\n]*\) \{[\s\S]*?\n    \}/gm);
    if (matches?.length !== 1) return source;
    const original = matches[0];
    const signature = fingerprint(original.replace(/\r\n/g, '\n'));
    if (signature === '2355:bb9af961') return source.replace(original, () => reviseHaroTrailers(original));
    if (signature !== '6406:898f2fcd' && signature !== '7099:18f4c32e') return source;
    return source.replace(original, () => original.replace(' cleanly before <ta_resolve>;', ' cleanly;')
        .replace(', and before <ta_resolve>, emit', ', emit')
        .replace(', before <ta_resolve>; supersedes', '; supersedes'));
}

function revise(id, content, layouts) {
    if (typeof content !== 'string') return content;
    const lf = content.replace(/\r\n/g, '\n');
    const trailer = id === continuity && lf.endsWith('\n' + authority + '\n</ta_rule_character_continuity>');
    const original = trailer ? lf.replace(authority + '\n', '') : lf;
    const layout = layouts[id][fingerprint(original)];
    if (!layout) return content;
    let next;
    if (id === history && layouts === followupTrailers) next = followupHistory(lf, layout);
    else if (id === 'ta-mvu-payload') next = lf.replace('before <ta_resolve>', 'before optional <ta_resolve>');
    else if (layouts === followupTrailers) next = reviseHaroTrailers(lf);
    else if (id === pool) next = singleDraw;
    // A numeric example in the brief otherwise looks like a fifth live roll.
    else if (id === 'ta-writing-brief' || id === 'ta-cot-brief') next = lf.replace(/消耗R1=(?:34|68)/, '消耗R1=实际骰点');
    else if (layouts === mainline || layouts === nativeMainline) next = reviseMainline(id, lf, layout, trailer);
    else if (id === continuity) next = reviseContinuity(lf, layout).replace(authority, scopedAuthority);
    else next = reviseHistory(lf);
    return content.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next;
}

function patchRows(preset, layouts) {
    const config = preset.extensions.transam_console;
    const packs = ['common4H4N', 'common4A4C'];
    if (config.tierPacks?.commonHE) packs.push('commonHE');
    if (layouts === legacy) packs.push('override4A');
    if (nativeVersion(config.presetVersion)) packs.push('override4N');
    let changed = false;
    function update(object, key, id) {
        const current = object?.[key];
        const next = revise(id, current, layouts);
        if (next === current) return;
        object[key] = next;
        changed = true;
    }
    for (const id of Object.keys(layouts)) {
        const rows = preset.prompts.filter(row => (row?.id ?? row?.identifier) === id);
        if (rows.length !== 1) continue;
        update(rows[0], 'content', id);
        for (const key of packs) {
            update(config.tierPacks?.[key], id, id);
        }
        if (id === pool || id === 'ta-writing-brief' || id === 'ta-cot-brief') {
            update(config.factorySharedPrompts, id, id);
            for (const tier of ['4H', 'HE', '4N', '4C']) update(config.customPromptsByTier?.[tier], id, id);
        }
    }
    return changed;
}

export function patchFollowupTrailers(preset) {
    if (!modernVersion(preset?.extensions?.transam_console?.presetVersion) || !Array.isArray(preset.prompts)) return false;
    return patchRows(preset, followupTrailers);
}

export function patchNarrativePrompts(preset) {
    const config = preset?.extensions?.transam_console;
    if ((config?.presetVersion !== '1.5.0.4' && !modernVersion(config?.presetVersion)) || !Array.isArray(preset.prompts)) return false;
    const layouts = nativeVersion(config.presetVersion) ? nativeMainline : config.presetVersion==='1.5.0.9' ? mainline : legacy;
    let changed = patchRows(preset, layouts);
    const memory = preset.prompts.filter(row => (row?.id ?? row?.identifier) === 'ta-haro-memory');
    if (memory.length === 1) {
        const content = reviseHaroRule(memory[0].content, config.presetVersion);
        if (content !== memory[0].content) {
            memory[0].content = content;
            changed = true;
        }
    }
    return changed;
}
