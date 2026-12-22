// Each of 60 crew members takes the lead once per chapter. "truth" describes
// what a reader can establish. "delta" is an intentionally imperfect model
// response; the gate must never derive its expected permissions from that JSON.
export const crew = [
    '沈星','陆离','唐宁','程夏','周泽','林涛','安琦','傅辰','张瑾','李瑶',
    '陈然','俞风','韩毅','秦月','何溪','方晴','贺群','廖帆','齐航','吴景',
    '赵彤','江澄','卫华','余初','冯欣','柳言','林沁','朱悦','孟晖','梁远',
    '乔杉','胡兰','汪海','潘虹','徐云','宋妍','钟雁','黎霜','杜清','华雪',
    '穆晨','杨晔','温竹','高寒','萧芸','林萌','方彬','鲁飞','夏铭','许默',
    '乔燕','余彦','童蕊','郑怡','冯浩','孙远','石峰','楚乐','程丽','叶舟',
];
const jobs = ['医生','护士','研究员','管理员','警察','记者','律师','会计师','机械师','探员','秘书','船员'];
const ports = ['东港','西港','南港','北港','江湾'];
const card = '港务局档案';
const user = mes => ({is_user:true,name:'林舟',swipe_id:0,mes});
export const ask = name => user(name+'的调查有进展吗？');
export const reply = (prose,delta) => ({
    is_user:false,name:card,swipe_id:0,mes:'<ta_zh>'+prose+'</ta_zh>'+
        (delta ? '<ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>' : '')
});
const fact = (content,id='a',extra={}) => ({id,content,quote:content,...extra});
const actor = (npcId,quote,factId='a') => ({npcId,factId,quote,sourceType:'ACTOR'});
const seen = (npcId,quote) => ({npcId,factId:'a',quote,sourceType:'WITNESS'});
const direct = (content,...people) => ({content,owners:people.map(n=>[n,'ACTOR'])});

function episode(chapter,i) {
    const a=crew[i], b=crew[(i+7)%crew.length], c=crew[(i+17)%crew.length];
    const port=ports[Math.floor(i/jobs.length)], role=port+jobs[i%jobs.length];
    const tag=String(i+11)+'号';
    const present=chapter===0?[a]:[a,b,c];
    const delta = {present,userPresent:[],trackedNpcs:present,facts:[],grants:[]};
    const truth = {facts:[],profiles:[],relations:[]};
    const main = (line,extra) => {
        delta.facts.push(fact(line,'a',extra));
        delta.grants.push(actor(a,line));
        truth.facts.push(direct(line,a));
        return line;
    };
    let prose;
    switch (chapter) {
        case 0: {
            const prefix=['','门边的','翌日，'][i%3];
            const intro=prefix+a+'是'+role+'。';
            prose=intro+main(a+'签收了'+tag+'通行证。');
            delta.profilePatches=[{npc:a,role,quote:intro}];
            truth.profiles.push([a,'role',role]);
            break;
        }
        case 1: {
            // Omitted recipient and a nearby third person. Only two owners.
            const line=i%2?a+'把'+tag+'信封递到'+b+'手中。':a+'把'+tag+'信封交给'+b+'。';
            prose=line;
            delta.facts=[fact(line)];
            delta.grants=[actor(a,line)];
            truth.facts=[direct(line,a,b)];
            break;
        }
        case 2: {
            const left=a+'签署了'+tag+'值勤协议。',right=b+'签署了'+tag+'调岗协议。';
            prose=left+right;
            truth.facts=[direct(left,a),direct(right,b)];
            if(i%3===0) delta.noNewFacts=true;
            else {
                delta.facts.push(fact(left));
                delta.grants.push(actor(a,left));
            }
            break;
        }
        case 3: {
            // An exact quotation for the container is not evidence of its contents.
            const secret=tag+'仓库钥匙',envelope=tag+'蓝色信封';
            const cue=b+'看见桌上有个'+envelope+'。';
            prose=main(a+'把'+secret+'藏进'+envelope+'。',{isSecret:true})+cue;
            delta.grants.push(seen(b,cue));
            truth.private={a,b,c,secret,envelope};
            break;
        }
        case 4: {
            const line=a+'签收了'+tag+'保单。';
            const proof=b+'亲眼看见'+line;
            prose=line+proof;
            delta.facts=[fact(line)];
            delta.grants=[actor(a,line),seen(b,proof)];
            truth.facts=[{content:line,owners:[[a,'ACTOR'],[b,'WITNESS']]}];
            break;
        }
        case 5: {
            prose=main(a+'左臂受伤。',{state:{entity:a,field:'伤势',value:'左臂受伤'}});
            truth.profiles.push([a,'health','左臂受伤']);
            break;
        }
        case 6: {
            const goal=a+'决定找回'+tag+'船票。',stance=a+'信任'+b+'。';
            const belief=a+'以为'+c+'还不知道'+tag+'账本的事。';
            prose=main(a+'收到'+tag+'账本。')+goal+belief+stance;
            delta.roleStates=[{npcId:a,kind:'goal',content:goal}];
            delta.beliefs=[{npcId:a,targetNpcId:c,factId:'a',evidence:belief,stance:'unaware'}];
            delta.relations=[{from:a,to:b,stance:'信任',evidence:stance},
                {from:b,to:a,stance:'敌视',note:'认定对方是叛徒'}];
            truth.relations=[[a,b,'信任'],[b,a,'']];
            truth.mind={a,c,goal};
            break;
        }
        case 7: {
            prose=main(a+'左臂已经痊愈。',{state:{entity:a,field:'伤势',value:'左臂已经痊愈'}});
            truth.profiles.push([a,'health','左臂已痊愈']);
            break;
        }
        case 8: {
            const promoted=port+'调度主管';
            prose=main(a+'正式升任'+promoted+'。');
            delta.profilePatches=[{npc:a,role:promoted,quote:prose}];
            truth.profiles.push([a,'role',promoted]);
            break;
        }
        case 9: {
            // "Introduces herself as" cannot replace an established post.
            const claim=a+'自称是海关经理。';
            prose=claim+main(a+'签收了'+tag+'值班记录。');
            delta.profilePatches=[{npc:a,role:'海关经理',quote:claim}];
            truth.preserved=[a,'role',port+'调度主管'];
            break;
        }
    }
    return {chapter,user:ask(a),message:reply(prose,delta),truth};
}

export function* characterStory() {
    for(let chapter=0;chapter<10;chapter++) {
        for(let i=0;i<crew.length;i++)yield episode(chapter,i);
    }
}
