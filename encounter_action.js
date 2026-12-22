// An exact event fingerprint, shared by local repair and the gap detector.
// Never compare a transfer or signing by a bag of words: two signatures
// can share a verb, a document type and even the same actor in one reply.
const handover=/^(?:亲手|亲自|当场)?(?:把|将)([\p{L}\d·]{2,36}?)(交给|交还给|递给|递交给|归还给|还给|送给|转交给|交到|递到)了?([\p{L}·]{2,24})$/u;
const received=/^从([\p{L}·]{2,18}?)的?手(?:中|里)接过了?([\p{L}\d·]{2,36})$/u;
const changing=/^(?:亲手|亲自|当场|正式|已经|刚刚)?(签署|签收|签下|接任|就任|升任|当选|接过|收下|找回|领到|取得|取回|丢失)了?([\p{L}\d·]{2,40})$/u;
const invalid=/不|没|未|若|假|命令|请求|要求|让|委托|试图|拒绝|想象|回忆|计划|将要|准备|答应|承诺|约定|告诉|听说|随后|然后|之前|之后|以为|决定|暗藏|藏有|装有|内藏|谎|心想|提议|希望|尝试|据说|企图|差点|想要|险些|从未|即将|取消|梦见|能否|是否|据称|想起|打算/u;

export function literalAction(line,roster) {
    if (typeof line!=='string' || line.length>100 || invalid.test(line)) return null;
    const s=line.trim().replace(/[。！!.,，]$/u,'');
    const names=roster.filter(n=>s.startsWith(n));
    if (names.length!==1) return null;
    const who=names[0], tail=s.slice(who.length);
    let from=who, to, item, verb;
    const hand=handover.exec(tail);
    const take=!hand && received.exec(tail);
    if (hand) {
        [,item,verb,to]=hand;
        if (verb.includes('到')) {
            const into=to.match(/^(.{2,18}?)的?手(?:中|里|上)$/u);
            if (!into) return null;
            to=into[1];
        }
        verb=verb.includes('还')?'还给':verb==='转交给'?'转交给':verb==='送给'?'送给':'交给';
    } else if (take) {
        [,from,item]=take;
        to=who;
        verb='交给';
    } else {
        const direct=changing.exec(tail);
        if (!direct) return null;
        [,verb,item]=direct;
    }
    if (to && (from===to || !roster.includes(from) || !roster.includes(to))) return null;
    if (roster.some(n=>item.includes(n))) return null;
    return {from,to,item,verb,key:JSON.stringify([from,to,verb,item])};
}

// “递给” can introduce an offer followed by a refusal. Never treat that
// offer as receipt or ask the reviewer to supply evidence for accepting it.
export function handoverRefused(prose,line,recipient) {
    if (!recipient || typeof line!=='string' || !prose || !/(?:交给|递给|送给|还给|交到|递到)/.test(line)) return false;
    const start=prose.indexOf(line), person=line.indexOf(recipient);
    if (start<0 || person<0 || !/(?:交给|递给|送给|还给|交到|递到)了?$/.test(line.slice(0,person))) return false;
    let after=prose.slice(start+person+recipient.length,start+person+recipient.length+54)
        .replace(/^(?:的?手(?:中|里|上))?[。.!！,，；;\s]*(?:但是|然而|可是|不过|但)?[，,\s]*/u,'');
    after=after.startsWith(recipient) ? after.slice(recipient.length) : after.replace(/^(?:对方|他|她)/u,'');
    return /^(?:却|竟|仍|并|根本|依旧|还是|当场|摇摇头|摆摆手|[，,\s]){0,5}(?:拒收|拒接(?!电话)|拒绝(?:了|接|收|伸手|拿|[。.!！?？]|$)|(?:不肯|没|没有|未|不愿|不)(?:接(?!电话|听|话|通|线|待|着|连|触)|收下|伸手|接受|拿)|把手缩了回去|缩回了手)/u.test(after);
}
