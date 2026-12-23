// Resolve the narrator of this particular assistant reply. The host's
// character name may be a book title. It is not a universal first person.
const modes=new Set(['first','second','third']);
const active=value=>modes.has(value) ? value : '';
const one=rows=>{
    const ids=new Set((Array.isArray(rows)?rows:[]).filter(r=>r?.enabled===true)
        .map(r=>(r.identifier||r.id||'').toString().match(/^ta-pov-(first|second|third)$/)?.[1]).filter(Boolean));
    return ids.size===1 ? [...ids][0] : '';
};

export function activeNarration(ctx,ta={}) {
    const announced=active(ta.narrationPov);
    if (announced) return announced;
    // The original P36 bridge predates the POV field. SillyTavern exposes
    // the selected prompt order independently of the preset's factory list.
    const settings=ctx?.chatCompletionSettings;
    if (!settings) return '';
    const orders=Array.isArray(settings.prompt_order)?settings.prompt_order:[];
    const bucket=orders.find(r=>ctx.characterId!=null && String(r?.character_id)===String(ctx.characterId)) ||
        orders.find(r=>Number(r?.character_id)===100001) || (orders.length===1?orders[0]:null);
    const result=bucket?.order?.some?.(r=>/^ta-pov-(?:first|second|third)$/u.test(r?.identifier||r?.id))
        ? one(bucket.order) : one(settings.prompts);
    if (!result) return '';
    return ta.live || settings.prompts?.some?.(p=>p?.identifier==='ta-pov-'+result &&
        p.content?.includes?.('<ta_rule_pov_'+result+'>')) ? result : '';
}

const dialogue=/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|《[^》]*(?:》|$)|(?:信中|信上|纸条上|日记里|短信里|屏幕上|留言中)(?:写着|写道|显示)?[：:][^\n]*|(?:^|\n)[\t ]*>[^\n]*/gu;
export const bareNarration=s=>String(s||'').replace(dialogue,m=>' '.repeat(m.length));
const firstRef=/我(?![们方国])|\b(?:I|me|my)\b/iu;

export function sourceNarration({graph, floor, row, text, mode='', linked=false, existing=null, stamp}) {
    const who=graph?.personaIdAtFloor?.(floor);
    if (!who || !row || row.is_user || row.is_system) return '';
    const prev=existing?.backfill || existing;
    if (prev && !existing.sourceDeleted && !prev.sourceDeleted &&
        (prev.swipe??0)===(row.swipe_id??0) && stamp &&
        (prev.floorStamp || prev.refs?.[0]?.[1])===stamp && active(prev.narrationPov)) return prev.narrationPov;
    const scene=bareNarration(text);
    // Older P36 chats may have been written in a different person. Do not
    // turn a card's own account into the player's just because it says I.
    const name=graph.npcs.get(who)?.name || who;
    const card=String(row.name||'').trim();
    const speaker=card && (scene.includes(card) || graph.npcs.has(card)) && card!==name;
    if (linked && mode==='first' && !firstRef.test(scene) && /[你您](?!们)/u.test(scene) &&
        !/【[^】]*视角】/u.test(scene)) return 'second';
    if (mode==='first' || !linked || speaker || !firstRef.test(scene) || /你(?!们)/u.test(scene)) return active(mode);
    const self=scene.match(/我(?![们方国])/gu) || [];
    const explicit=/【(?:主角|玩家)视角】/u.test(scene);
    if (explicit || (self.length>=2 && !scene.includes(name) && !/【[^】]*视角】/u.test(scene) &&
        /(?:抱着|带着|牵着|对着|问|告诉|递给|拉着|回答|搀着)我|我(?:看到|看见|听见|认出|问|推开|走进|接过|签收)/u.test(scene))) return 'first';
    return active(mode);
}

export function perspectiveHint(mode,name) {
    if (!name) return '';
    const rule=mode==='first'?'第一人称旁白的“我”指':mode==='third'?'第三人称使用真名、明确别名或指代唯一的代词指':
        mode==='second'?'第二人称旁白的“你”指':'旁白“你”通常指';
    return rule+name+'。引语、书信各按说话人，切换视角按本段，保留原句。';
}

// A view of narration only, aligned to UTF-16 offsets of the original.
// Mark the scoped protagonist as 你 for existing checks. Neither original
// messages nor any stored quote is transformed.
export function roleNarration(prose,mode,names=[],others=[]) {
    const plain=bareNarration(prose).replace(/您(?!们)/gu,'你');
    if (!mode && !/视角/u.test(plain)) return plain;
    const own=names.filter(Boolean);
    const rival=others.filter(n=>n?.length>=2 && !own.some(a=>a.includes(n)));
    let pov=mode;
    let lastOwn=false;
    const parts=[];
    // Keep headings and punctuation, including newlines, at their offsets.
    for (const m of plain.matchAll(/[^\n.!?。！？；;]+[.!?。！？；;]?|[\s\S]/gu)) {
        let line=m[0];
        const heading=line.match(/^\s*(?:【|\[|#{1,5}\s*)(?:视角[:：]\s*([\p{L}·]{1,32})|([\p{L}·]{1,32})视角)(?:】|\]|(?=\s|$))/u);
        if (heading) {
            const label=heading[1]||heading[2];
            pov=({'第一人称':'first','第二人称':'second','第三人称':'third'})[label] ||
                (own.includes(label)||/^(?:玩家|主角)$/u.test(label)?'first':'other');
            lastOwn=false;
        }
        if (/镜头一转|转场|与此同时|另一边|另一处|^---/u.test(line)) {
            lastOwn=false;
            if (pov==='first') pov='';
        }
        if (pov==='other') line=line.replace(/你(?!们)/gu,'〇');
        if (pov==='first') {
            line=line.replace(/你(?!们)/gu,'〇').replace(/我(?![们方国])/gu,'你');
        } else if (pov==='third' && line.trim()) {
            const subject=line.trimStart().replace(/^[^：:]{1,40}[：:]\s*/u,'');
            const explicit=own.some(n=>subject.startsWith(n) && !/^[的们与和、及]/u.test(subject.slice(n.length)));
            const mixed=rival.some(n=>line.includes(n)) || /别人|对方|旁人|众人|两人|另一|有人|那人|他们|她们/u.test(line);
            const pronoun=/^(\s*(?:随后|接着|紧接着|随即|然后|于是|这时|此时)?[，,]?\s*)[他她](?![们的])/u;
            const continues=lastOwn && !mixed && pronoun.test(line);
            if (continues) line=line.replace(pronoun,'$1你');
            lastOwn=!mixed && (explicit || continues);
        }
        parts.push(line);
    }
    return parts.join('');
}
