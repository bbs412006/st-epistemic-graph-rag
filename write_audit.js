// Haro runtime · Local author diagnostics only. Do not put these on events,
// model inputs or the shareable, redacted workflow timeline.
const WRITE_AUDIT_LIMIT = 240;
const writeAuditFields = {origin:32,stage:16,result:10,reason:100,character:48,via:48,sourceType:18,
    shortId:20,factId:72,excerpt:88};
function writeAuditText(value, limit) {
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
    const s = String(value).replace(/\s+/gu,' ').trim()
        .replace(/(?:https?:\/\/|Bearer\s+|sk-)[^\s，。]+/giu,'[已隐藏]');
    return s.length > limit ? s.slice(0,limit-1)+'…' : s;
}

export function createWriteAudit(origin = '') {
    return {origin,rows:[],omitted:0};
}

function pushWriteRow(audit,row,limit=WRITE_AUDIT_LIMIT) {
    if (audit.rows.length >= limit) {
        audit.omitted++;
        const repair=row.result==='已补齐';
        if (!row.issue && !repair) return;
        // Preserve problems ahead of routine writes. At capacity keep the
        // newest decisions, so a later retry can still explain the result.
        let replace = audit.rows.findIndex(r=>!r.issue && r.result!=='已补齐');
        if (replace<0 && repair) {
            // Never keep a stale "pending" verdict after a known recovery.
            replace=audit.rows.findIndex(r=>r.factId===row.factId && r.character===row.character);
        }
        audit.rows.splice(Math.max(0,replace),1);
    }
    audit.rows.push(row);
}

export function appendWriteAudit(to,from,rollback = '') {
    if (!to || !from) return;
    to.omitted+=from.omitted || 0;
    for (const row of from.rows) {
        pushWriteRow(to,rollback && !row.issue && ['已写入','已补齐','已更新','已持有'].includes(row.result)
            ? {...row,result:'未保存',issue:true,reason:rollback} : row);
    }
}

// Normalize on both insertion and restore. Never spread provider objects,
// original quotes, rejected contents or attached diagnostics into the log.
export function copyWriteAudit(value,limit=WRITE_AUDIT_LIMIT) {
    if (!Array.isArray(value?.rows)) return undefined;
    const out=createWriteAudit();
    out.omitted=Number.isSafeInteger(value.omitted) && value.omitted>0 ? value.omitted : 0;
    for (const r of value.rows) {
        if (!r || typeof r!=='object') continue;
        const row={issue:r.issue===true};
        if (Number.isSafeInteger(r.floor)) row.floor=r.floor;
        for (const [key,max] of Object.entries(writeAuditFields)) {
            const text=writeAuditText(r[key],max);
            if (text) row[key]=text;
        }
        if (row.result && row.stage) pushWriteRow(out,row,limit);
    }
    return out.rows.length ? {rows:out.rows,omitted:out.omitted} : undefined;
}

function formatLocalFactId(raw) {
    if (!raw) return '未编号';
    const bf = raw.match(/^eg-backfill:.*\/(\d+)$/);
    if (bf) return '候选 #' + (Number(bf[1]) + 1);
    return '候选 ' + raw;
}

export function auditWrite(audit,graph,floor,claim,stage,result,reason,issue=true,{local=false,origin}={}) {
    if (!audit) return;
    const id=claim?.factId;
    // A rejected local id such as "f1" must not resolve to an unrelated
    // historical fact with that short id.
    const fact=!local && typeof id==='string' && graph?.facts?.get(id);
    const npcId=claim?.npcId;
    const name=graph?.npcs?.get(npcId)?.name || npcId;
    const row={floor,stage,result,reason,issue,origin:origin || audit.origin,
        character:writeAuditText(name,48),sourceType:writeAuditText(claim?.sourceType,18),
        via:writeAuditText(graph?.npcs?.get(claim?.sourceNpc)?.name || claim?.sourceNpc,48),
        shortId:fact?.shortId,factId:writeAuditText(id,72),
        excerpt:writeAuditText(fact?.content,88)};
    if (local) {
        row.factId=formatLocalFactId(row.factId);
    }
    pushWriteRow(audit,row);
}

export function grantDecisionLogger(audit,graph,floor,stage='知情核验',repair=false) {
    if (!audit) return undefined;
    return (grant,reason,info={})=>{
        const pair={factId:info.factId || grant.factId,npcId:info.npcId || grant.npcId,
            sourceType:info.sourceType || grant.sourceType || 'WITNESS',sourceNpc:grant.sourceNpc};
        const at=grant.learnedAtMsg ?? floor;
        if (reason) return auditWrite(audit,graph,at,pair,stage,'未写入',reason);
        if (graph._evidenceAt && !graph._evidenceAt(pair.npcId,pair.factId,at)) {
            return auditWrite(audit,graph,at,pair,stage,'不可用','已有记录，但在本楼没有可用的知情版本');
        }
        const result=info.existing ? '已更新' : repair ? '已补齐' : '已写入';
        auditWrite(audit,graph,at,pair,stage,result,
            info.existing ? '已合并到原有记忆，未新增重复条目' : '通过知情核验',false);
    };
}

// Capture verified local additions and unclaimed facts after attribution,
// including when a different role already has a memory on this floor.
export function auditFactOwners(audit,graph,ids,floor) {
    if (!audit) return;
    const handled=new Map();
    for (const row of audit.rows) {
        const key=row.shortId || row.factId;
        if (!handled.has(key)) handled.set(key,new Map());
        const actors=handled.get(key);
        if (!actors.has(row.character) || !row.issue) actors.set(row.character,!row.issue);
    }
    for (const id of new Set(ids)) {
        const fact=graph.facts.get(id);
        if (!fact) continue;
        const noted=handled.get(fact.shortId || writeAuditText(id,72)) || new Map();
        let found=false;
        for (const [npcId,edges] of graph.knowledgeEdges || []) {
            if (!edges.has(id)) continue;
            const edge=graph._evidenceAt?.(npcId,id,floor);
            if (!edge) continue;
            found=true;
            const name=writeAuditText(graph.npcs.get(npcId)?.name || npcId,48);
            if (noted.get(name)) continue;
            noted.set(name,true);
            auditWrite(audit,graph,edge.learnedAtMsg ?? floor,{factId:id,npcId,sourceType:edge.sourceType},
                '归属复核','已持有','核验后该角色已有可用记忆',false);
        }
        // Only list explicit, known role links. Presence or a mention is
        // not permission to create an edge, or a reason to call the model.
        for (const npcId of Array.isArray(fact.entities) ? fact.entities : []) {
            const npc=graph.npcs?.get(npcId);
            if (!npc) continue;
            const name=writeAuditText(npc.name || npcId,48);
            if (noted.has(name)) continue;
            const why=fact.authorRevoked?.includes(npcId) ? '人工撤权，不自动恢复' :
                graph.knowledgeEdges.get(npcId)?.get(id)?.forgotten ? '已遗忘，不自动恢复' : '';
            auditWrite(audit,graph,fact.messageId ?? floor,{factId:id,npcId},'归属复核',why?'未写入':'未提授权',
                why || '事实关联了该角色，但未提出知情授权。仅被提及不能证明知情',!!why || !found);
            noted.set(name,false);
        }
        if (found || noted.size) continue;
        const reason=fact.sheetProof ? '已计入档案' : fact.worldVerified ? '已核验为背景' : '';
        auditWrite(audit,graph,fact.messageId ?? floor,{factId:id},'归属复核',reason?'未分配':'未写入',
            reason || '事实已入图，未收到可用的知情人授权',!reason);
    }
}

export function auditReviewGaps(audit,graph,floor,gaps,reason='发现可能漏记的知情人，尚缺有效授权') {
    if (!audit) return;
    for (const gap of gaps) {
        const why=gap.kind==='grant' ? reason : gap.kind==='commitment' ? '约定缺少可核对的依据' : '原文存在尚未核实的事实';
        auditWrite(audit,graph,floor,gap,'逐条复核','待核实',why);
    }
}

export function writeSourceLabel(source) {
    const refs=source?.refs || [];
    const range=refs.length>1 ? ' #'+refs[0][0]+'–#'+refs.at(-1)[0] : '';
    return (source?.book?'大总结':'原楼')+range+
        (!source?.book && source?.swipe>0 ? ' 第'+(source.swipe+1)+'个回复':'')+
        (Number.isInteger(source?.partIndex)?' 第'+(source.partIndex+1)+'段':'');
}

const auditTypes = {ACTOR:'亲身经历 亲历',WITNESS:'亲眼目击',HEARSAY:'听闻转述 听传',INFERRED:'线索推测',RUMOR_FALSE:'轻信传言 谣言'};
export function matchesWriteRow(row,q) {
    if (!q) return true;
    if (/^#\d+$/.test(q)) return row.floor===Number(q.slice(1));
    if (/^f\d+$/i.test(q)) return row.shortId?.toLowerCase()===q.toLowerCase();
    return [row.origin,row.stage,row.result,row.reason,row.character,row.via,row.shortId,row.factId,row.excerpt,
        row.sourceType,auditTypes[row.sourceType],'第'+row.floor+'楼'].join(' ').toLowerCase().includes(q.toLowerCase());
}
