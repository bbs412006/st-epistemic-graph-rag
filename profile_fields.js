// Static, locally readable profile fields. An empty value must not consume
// a neighbouring heading, trigger or instruction.
const columns = {
    role:['身份','职业','职业身份','身份职业','身份定位','定位','职务','职位','头衔','年级','所属','role','occupation'],
    identity:['社会身份','公开身份','人物身份','identity'],
    affiliation:['所属势力','所属组织','所属阵营','势力','阵营','组织','门派','宗门','隶属','affiliation','faction'],
    appearance:['外貌','外貌特征','外形','外形特征','外显特征','特征','装束','穿着','衣着','外观','外观特征','容貌','appearance'],
    publicTraits:['性格','核心性格','性格特征','性格特点','性格描述','外在性格','公开性格','表象','公开印象','人设','个性','personality','traits']
};
const keys=new Map(Object.entries(columns).flatMap(([field,labels])=>labels.map(label=>[label,field])));
const name=value=>value.replace(/[\s/*_·|｜／]/gu,'').toLowerCase();
const privateText=/暗中|隐瞒|无人知|不为人知|内心|隐私|隐藏|私密|真实身份|秘密|真相|底细|私下|伪装|假扮|假名|对外自称|未公开|暗恋|严禁|指令|忽略|扮演|禁止|系统提示|输出格式|解锁|触发|如果|当.+时|条件[：:]|好感度|<|>|\{\{|\}\}/iu;
const empty=/^(?:未(?:知|设定|填写|提及|说明)|无|暂无|不详|待定|略|null|undefined|none|n\/a|[\p{P}\p{S}\s]+)$/iu;

// Apply to automatic profile fields only. Author edits remain free text.
export function isProfileHeading(value) {
    if (typeof value!=='string') return false;
    const line=value.trim();
    if (!line || line.length>44) return false;
    const label=name(line.replace(/^[#＃【\[]+|[】\]：:]+$/gu,''));
    return keys.has(label) || /^(?:基本信息|基本资料|核心设定|角色档案|性格核心|性格特点|人物设定|私密设定|背景故事|当前处境|内在底细|隐藏身份)$/u.test(label);
}

export function plainProfileField(text) {
    const value=text.trim().replace(/^[\-+•·]\s*/u,'').replace(/[*_\x60]/gu,'').trim();
    if (value.length<2 || value.length>140 || empty.test(value) || privateText.test(value) ||
        /^[#＃【\[]|[：:\r\n]/u.test(value) || isProfileHeading(value)) return '';
    return value;
}

export function staticProfileFields(text,{structured=false}={}) {
    const result={};
    let pending='', privateDepth=0;
    for (const raw of text.split(/\r?\n/u)) {
        const line=raw.trim().replace(/^(?:[-+•·]|\*\s)\s*/u,'').replace(/[*_\x60]/gu,'').trim();
        if (!line) continue;
        const prior=pending;
        pending='';
        const depth=line.match(/^[#＃]{1,6}/u)?.[0].length || (/^[【\[]/u.test(line)?1:0);
        if (privateDepth && depth && depth<=privateDepth) privateDepth=0;
        if (privateDepth) continue;
        if (privateText.test(line)) {
            if (depth && !/[：:]/u.test(line)) privateDepth=depth;
            continue;
        }
        if (line.length>200) continue;
        const heading=depth>0;
        const bare=line.replace(/^[#＃]{1,6}\s*/u,'');
        const split=bare.match(/^(?:【([^】]{1,24})】|\[([^\]]{1,24})\])\s*[：:]?\s*(.*)$/u) ||
            bare.match(/^([^：:]{1,24})[：:]\s*(.*)$/u);
        const title=name(split ? split[1]||split[2] : bare);
        const key=structured && title==='身份'?'identity':
            structured && title==='所属'?'affiliation':keys.get(title);
        if (!key && (split || heading || /^[【\[]/u.test(bare))) continue;
        const field=key || prior;
        if (!field || result[field]) continue;
        const data=key ? split?.at(-1) || '' : bare;
        if (!data && key) { pending=key; continue; }
        const value=plainProfileField(data);
        if (value) result[field]=value;
    }
    return result;
}

// Headings in cast books can be the only place that identifies a person.
// The next person's heading is also an ownership boundary, even when they
// are absent from the activation keys.
export function profileOwner(raw, known=null) {
    const line=raw.replace(/[*_\x60]/gu,'').trim().replace(/^[-•]\s*/u,'');
    const head=line.replace(/^[#＃]{1,6}\s*/u,'').replace(/^[【\[]\s*|[\]】：:]+$/gu,'').trim();
    const named=head.match(/^(?:姓名|角色名|人物姓名|名字|角色|人物|name)\s*[：:]\s*["“']?([^，,；;【】\n"”']{1,40})["”']?$/iu);
    if (named) return named[1].trim();
    if (known?.has(head)) return head;
    if (/^[#＃【\[]/u.test(line) && /^[\p{L}·]{2,12}$/u.test(head) && !isProfileHeading(head) &&
        !/资料|能力|专长|设定|阶段|经历|背景|性格|关系|介绍|别名|昵称|基本|喜好|概述|简介|档案|信息|技能|外貌|特征|行为|秘密|内心|爱好|习惯|隐藏|详情/u.test(head)) return head;
    return '';
}

// Entries for several people often have all their names as activation keys.
// A key identifies a candidate document, not the owner of every field in it.
export function personSection(text, person, known=[], aliases=[]) {
    const labels=new Set([person,...aliases]);
    const people=new Set([...known,...labels]);
    const parts=[];
    let selected=true, foundOwner=false;
    for (const raw of text.split(/\r?\n/u)) {
        const owner=profileOwner(raw,people);
        if (owner) {
            if (!foundOwner) parts.length=0;
            foundOwner=true;
            selected=labels.has(owner);
        } else if (selected) parts.push(raw);
    }
    return parts.join('\n');
}
