import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import * as legacy from '../backfill.js';
import * as floor from '../floor_source.js';
import * as parser from '../model_json.js';
import * as extraction from '../story_filter.js';

// Parse native module requests, including re-exports. No host globals or browser
// are required and no code from the inspected modules is evaluated here.
test('所有运行模块的静态依赖无环，内部调用不再经由旧回填入口',()=>{
    const graph=JSON.parse(execFileSync(process.execPath,[
        '--no-warnings','--experimental-vm-modules','--input-type=module','-e',`
        import vm from 'node:vm';
        import fs from 'node:fs';
        const files=fs.readdirSync('.').filter(f=>f.endsWith('.js'));
        const graph={};
        for(const file of files){
            const module=new vm.SourceTextModule(fs.readFileSync(file,'utf8'));
            const deps=module.moduleRequests?.map(r=>r.specifier) ?? module.dependencySpecifiers;
            graph[file]=deps.filter(d=>d.startsWith('./')).map(d=>d.slice(2));
        }
        console.log(JSON.stringify(graph));
        `], {cwd:new URL('../',import.meta.url),encoding:'utf8'}));
    const visited=new Set();
    function walk(file,stack) {
        assert.ok(graph[file], '缺少运行模块 '+file);
        assert.ok(!stack.includes(file), [...stack,file].join(' → '));
        if(visited.has(file))return;
        visited.add(file);
        for(const dep of graph[file]){
            assert.notEqual(dep,'backfill.js',file+' 应直接依赖功能模块');
            walk(dep,[...stack,file]);
        }
    }
    for(const file of Object.keys(graph))walk(file,[]);
    assert.deepEqual(graph['model_json.js'],[]);
    for(const file of ['backfill_decode.js','backfill_sources.js','floor_coverage.js','archive_coverage.js',
        'backfill_merge.js','floor_source.js','story_filter.js','backfill_evidence.js']) {
        assert.ok(graph[file].every(dep=>!dep.startsWith('runtime_')&&dep!=='memory_panel.js'&&dep!=='host_events.js'),file);
    }
    console.log('ES modules checked',visited.size);
});
test('2.4.0 的每个入口仍然可导入，并且与新入口指向同一实现',()=>{
    const names=readFileSync(new URL('./fixtures/backfill-240-exports.txt',import.meta.url),'utf8').trim().split('\n');
    for(const name of names)assert.ok(name in legacy,name);
    for(const owner of [floor,parser,extraction])for(const key of Object.keys(owner)){
        if(key in legacy)assert.equal(legacy[key],owner[key]);
    }
});
