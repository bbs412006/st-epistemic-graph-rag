import assert from 'node:assert/strict';
import test from 'node:test';
import { layout, pageSize, route } from '../relation_geometry.js';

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

test('主角居中，切换焦点时节点稳定，四人构图采用上、左下、右下布局',()=>{
    const m = graph(3);
    const {positions,orbit} = layout(m,[],0);
    const [[x,y],[topX,topY],[leftX,leftY],[rightX,rightY]] = positions.values();
    assert.deepEqual([x,y],[orbit.cx,orbit.cy]);
    assert.ok(topX===x && topY<y && leftX<x && leftY>y && rightX>x && rightY>y);
    assert.deepEqual(layout(m,[m.group[2],m.center],0,positions).positions,positions);
    assert.equal(layout(graph(0),[],0).positions.size,1);
});

test('每种人数下的箭头方向正确、双向分离、路径避开旁人',()=>{
    let checked=0;
    for(let n=1;n<=8;n++) {
        const {positions}=layout(graph(n),[],0);
        for (const [a,start] of positions) for (const [b,end] of positions) {
            if (a===b) continue;
            for (const both of [false,true]) {
                const path=route(a,b,both,positions);
                const nums=path.d.match(/-?\d+(?:\.\d+)?/g).map(Number);
                const [x,y]=nums, [u,v]=path.end;
                assert.deepEqual(nums.slice(-2),path.end);
                assert.ok(Math.abs(Math.hypot(x-start[0],y-start[1])-28)<.02);
                assert.ok(Math.abs(Math.hypot(u-end[0],v-end[1])-28)<.02);
                assert.ok(Math.cos(path.angle*Math.PI/180)*(end[0]-u)+Math.sin(path.angle*Math.PI/180)*(end[1]-v)>27.9);
                if (both) {
                    assert.match(path.d,/Q/);
                    const opposite=route(b,a,true,positions);
                    assert.ok(Math.hypot(opposite.end[0]-x,opposite.end[1]-y)>7);
                }
                const [cx,cy]=nums.length===6?nums.slice(2,4):[(x+u)/2,(y+v)/2];
                for(let i=0;i<=64;i++){
                    const t=i/64, s=1-t;
                    const px=s*s*x+2*s*t*cx+t*t*u, py=s*s*y+2*s*t*cy+t*t*v;
                    assert.ok(px>=4 && px<=322 && py>=4 && py<=280);
                    for (const [id,[ox,oy]] of positions) {
                        if (id!==a && id!==b) assert.ok(Math.hypot(px-ox,py-oy)>30);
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
