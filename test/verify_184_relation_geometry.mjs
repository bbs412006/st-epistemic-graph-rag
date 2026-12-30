import assert from 'node:assert/strict';
import test from 'node:test';
import { CHART_VIEWBOX, captionY, layout, pageSize, route, sealRadius } from '../relation_geometry.js';
import { extractSurname } from '../relation_art.js';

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

test('星图使用对称星形布局与直线平行双轨，切换人物不重排',()=>{
    const m=graph(5);
    const {positions}=layout(m,[],0);
    assert.deepEqual([...positions.values()],[[300,210],[89,163],[511,163],[170,333],[430,333],[300,58]]);
    assert.deepEqual([...positions].map(([id,pt])=>captionY(pt,id===m.center)),[38,33,33,33,33,-30]);
    assert.equal(layout(m,[m.group[3],m.center],0,positions).positions,positions);
    const forward=route(m.group[1],m.center,true,positions);
    const reverse=route(m.center,m.group[1],true,positions);
    assert.match(forward.d,/^M-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?L-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/);
    assert.match(reverse.d,/^M-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?L-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/);
    assert.notEqual(forward.d,reverse.d);
    assert.ok(Array.isArray(forward.title) && Array.isArray(reverse.title));
    assert.ok(Math.hypot(forward.title[0]-reverse.title[0], forward.title[1]-reverse.title[1]) >= 20);
    assert.equal(route(m.group[1],m.center,true,positions),forward);
    assert.deepEqual([...layout(graph(0),[],0).positions.values()],[[300,210]]);
});

function lineSamples(path) {
    assert.match(path.d,/^M-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?L-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/);
    const [x,y,u,v]=path.d.match(/-?\d+(?:\.\d+)?/g).map(Number);
    assert.deepEqual([x,y],path.start);
    assert.deepEqual([u,v],path.end);
    return Array.from({length:65},(_,i)=>{
        const t=i/64;
        return [x+(u-x)*t, y+(v-y)*t];
    });
}

test('全部星位组合使用纯直线、双向平行错开、避让非端点方印且标签位于画布内',()=>{
    let checked=0;
    for (let n=1;n<=8;n++) {
        const m=graph(n), {positions}=layout(m,[],0);
        const radius=id=>sealRadius(id===m.center);
        for (const [a,start] of positions) for (const [b,end] of positions) {
            if (a===b) continue;
            for (const both of [false,true]) {
                const path=route(a,b,both,positions);
                const points=lineSamples(path);
                const [x,y]=path.start, [u,v]=path.end;
                assert.ok(Math.hypot(x-start[0],y-start[1]) >= radius(a)+6);
                assert.ok(Math.hypot(u-end[0],v-end[1]) >= radius(b)+9);
                const theta=path.angle*Math.PI/180;
                const dirDot = Math.cos(theta)*(u-x) + Math.sin(theta)*(v-y);
                assert.ok(dirDot > 0, 'arrowhead direction must align with straight segment');
                const opposite=both?route(b,a,true,positions):null;
                if (opposite) {
                    assert.ok(Math.hypot(opposite.end[0]-x,opposite.end[1]-y) > 10, 'bidirectional tracks must be cleanly separated');
                    assert.ok(path.title && opposite.title);
                    assert.ok(Math.hypot(path.title[0]-opposite.title[0], path.title[1]-opposite.title[1]) >= 18);
                }
                for (const [px,py] of points) {
                    assert.ok(px>=4 && px<=CHART_VIEWBOX.width-4 && py>=4 && py<=CHART_VIEWBOX.height-4);
                    for (const [id,p] of positions) {
                        if (id===a || id===b) continue;
                        assert.ok(Math.hypot(px-p[0],py-p[1]) > radius(id)+2, `straight line ${a}->${b} (n=${n}, both=${both}) must clear ${id}`);
                    }
                }
                if (path.title) {
                    const [tx,ty]=path.title;
                    assert.ok(tx>=20 && tx<=CHART_VIEWBOX.width-20 && ty>=12 && ty<=CHART_VIEWBOX.height-12);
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

test('姓氏提取支持单姓、复姓、外文与空值兜底',()=>{
    assert.equal(extractSurname('林舟'), '林');
    assert.equal(extractSurname('沈星'), '沈');
    assert.equal(extractSurname('洛玉衡'), '洛');
    assert.equal(extractSurname('欧阳雪'), '欧阳');
    assert.equal(extractSurname('上官婉儿'), '上官');
    assert.equal(extractSurname('诸葛亮'), '诸葛');
    assert.equal(extractSurname('司马懿'), '司马');
    assert.equal(extractSurname('欧阳'), '欧');
    assert.equal(extractSurname('Alice Vance'), 'V');
    assert.equal(extractSurname('Sherlock'), 'S');
    assert.equal(extractSurname(''), '？');
});
