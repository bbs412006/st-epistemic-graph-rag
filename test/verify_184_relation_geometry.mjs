import assert from 'node:assert/strict';
import test from 'node:test';
import { captionY, layout, pageSize, route } from '../relation_geometry.js';

function graph(n, dense=false) {
    const group = Array.from({length:n+1}, (_, i) => 'person'+i);
    const center = group[0];
    const adjacent = new Map(group.map(id => [id,new Set()]));
    const parent = new Map(group.slice(1).map(id => [id,center]));
    const links = [];
    for (let i=1;i<=n;i++) {
        for (let j=0;j<(dense?i:1);j++) {
            const a=group[i], b=group[j];
            adjacent.get(a).add(b);
            adjacent.get(b).add(a);
            links.push([a,b]);
            if (dense && (i+j)%2===0) links.push([b,a]);
        }
    }
    return {group, center, adjacent, linked:new Set(group), parent, links};
}

test('星图使用预览稿的中心、主星位、双向弧线和态度标签，切换人物不重排',()=>{
    const m=graph(5);
    const {positions}=layout(m,[],0);
    assert.deepEqual([...positions.values()],[[180,148],[48,138],[301,84],[109,242],[145,52],[278,241]]);
    assert.deepEqual([...positions].map(([id,pt])=>captionY(pt,id===m.center)),[43,36.5,36.5,36.5,-27,36.5]);
    assert.equal(layout(m,[m.group[3],m.center],0,positions).positions,positions);
    const forward=route(m.group[1],m.center,true,positions);
    const reverse=route(m.center,m.group[1],true,positions);
    assert.match(forward.d,/Q115,178 /);
    assert.match(reverse.d,/Q114,104 /);
    assert.deepEqual(forward.title,[112,183]);
    assert.deepEqual(reverse.title,[113,103]);
    assert.equal(route(m.group[1],m.center,true,positions),forward);
    assert.deepEqual([...layout(graph(0),[],0).positions.values()],[[180,148]]);
});

function samples(path) {
    const [x,y,cx,cy,u,v]=path.d.match(/-?\d+(?:\.\d+)?/g).map(Number);
    assert.deepEqual([u,v],path.end);
    return Array.from({length:97},(_,i)=>{
        const t=i/96, s=1-t;
        return [s*s*x+2*s*t*cx+t*t*u,s*s*y+2*s*t*cy+t*t*v];
    });
}

test('全部星位组合的连线避让图标、姓名及态度标签，双向箭头可区分',()=>{
    let checked=0;
    for (let n=1;n<=8;n++) {
        const m=graph(n), {positions}=layout(m,[],0);
        const radius=id=>id===m.center?23:16.5;
        for (const [a,start] of positions) for (const [b,end] of positions) {
            if (a===b) continue;
            for (const both of [false,true]) {
                const path=route(a,b,both,positions);
                const points=samples(path);
                const [x,y]=points[0], [u,v]=path.end;
                assert.ok(Math.abs(Math.hypot(x-start[0],y-start[1])-radius(a)-6)<.02);
                assert.ok(Math.abs(Math.hypot(u-end[0],v-end[1])-radius(b)-6)<.02);
                const theta=path.angle*Math.PI/180;
                assert.ok(Math.cos(theta)*(end[0]-u)+Math.sin(theta)*(end[1]-v)>radius(b)+5.9);
                const opposite=both?route(b,a,true,positions):null;
                if (opposite) {
                    assert.ok(Math.hypot(opposite.end[0]-x,opposite.end[1]-y)>7);
                    if(path.title && opposite.title) {
                        assert.ok(Math.abs(path.title[0]-opposite.title[0])>=36 ||
                            Math.abs(path.title[1]-opposite.title[1])>=18);
                    }
                }
                const titles=[path.title,opposite?.title].filter(Boolean);
                for(const [px,py] of points) {
                    assert.ok(px>=3 && px<=357 && py>=3 && py<=297);
                    for(const [tx,ty] of titles) assert.ok(Math.abs(px-tx)>=18 || Math.abs(py-ty)>=9);
                    for(const [id,p] of positions) {
                        const baseline=p[1]+captionY(p,id===m.center);
                        assert.ok(Math.hypot(px-p[0],py-p[1])>radius(id)+2);
                        assert.ok(Math.abs(px-p[0])>=28 || Math.abs(py-baseline+5)>=10);
                    }
                }
                if(path.title){
                    const [tx,ty]=path.title;
                    assert.ok(tx>=18 && tx<=342 && ty>=9 && ty<=291);
                    for(const [id,p] of positions){
                        const dx=Math.abs(tx-p[0]),dy=Math.abs(ty-p[1]);
                        assert.ok(Math.hypot(Math.max(0,dx-18),Math.max(0,dy-9))>=radius(id)+2);
                        assert.ok(dx>=46 || Math.abs(ty-p[1]-captionY(p,id===m.center)+5)>=19);
                    }
                }
                checked++;
            }
        }
    }
    assert.equal(checked,480);
});

test('密集图仅绘制实际方向，保留焦点连线、跨页查找与所有角色',()=>{
    const m=graph(49,true);
    const seen=new Set();
    for(let page=0;page<Math.ceil(49/pageSize(m));page++) {
        const {positions}=layout(m,[],page);
        assert.ok(positions.size<=9);
        for(const id of positions.keys()) seen.add(id);
    }
    assert.deepEqual(seen,m.linked);
    const focus=m.group[48], target=m.group[9];
    const {positions,visible,sparse}=layout(m,[focus,target],0);
    assert.ok(sparse && positions.has(focus) && positions.has(target));
    assert.ok(visible.every(pair=>m.links.includes(pair)));
    const active = pair => pair.includes(focus) && pair.every(id=>positions.has(id));
    assert.deepEqual(visible.filter(active),m.links.filter(active));
});
