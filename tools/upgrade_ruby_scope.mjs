// Build a companion directory without touching the original RUBY install.
// Usage: node tools/upgrade_ruby_scope.mjs <3.1.2-haro.6> <new empty path>
import {readFileSync,writeFileSync,existsSync,cpSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,relative,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const stock={
    'index.js':'819799db677d56ed1e747b351c7896869f02b8155d3a0fffc4366e46e310e800',
    'src/haro.js':'a78d64d57bc8e93e4425656d07965db8676d9601f5f38203815e80a2466d9f2f',
    'src/engine.js':'da3cdd53b466512caca944b6f74b95c8cb1eabc242c5e4a7cce7e68b6febb429',
    'manifest.json':'ab5116a60cc1a45da18a847219fcef60fd22604bf91b88c4fa3df12fee60a0b4'
};

function scopeFor(view,ignoreLatest,writing=false) {
    const chat=ctx()?.chat;
    if (!chat?.length || view.error) return null;
    const toIndex=ignoreLatest ? findAiReplyIndexByOrdinal(chat,countAiReplies(chat)-1) : chat.length-1;
    if (!Number.isInteger(toIndex) || toIndex<0) return null;
    return {chatId:view.chatId, purpose:'analysis',fromIndex:0,toIndex,perspective:view.mode,npcId:view.npc,writing};
}

async function reserveHaro(view,ignoreLatest,writing=false,existing=null) {
    const api=view.api;
    if (api.capabilities?.scopedTasks!==1) {
        if (api.prepareAnalysis && !await api.prepareAnalysis(view.chatId)) throw Error('聊天已改变，请重新分析');
        return null;
    }
    const query=scopeFor(view,ignoreLatest,writing);
    if (!query) throw Error('哈啰没有可读取的增量');
    if (existing) {
        if (!existing.current()) throw Error('分析前图谱或授权已改变');
        return null; // The preset owns and releases its reservation.
    }
    // Pre-scope P36 acquires its own writer lock after prepareAnalysis().
    // Do not wait for that lock to clear inside the very same call. Still
    // require a settled graph, current public scope and an enabled host.
    if (writing && view.mode==='public' && globalThis.__taRubyAnalysisBusy?.(view.chatId)) {
        if (!await api.prepareAnalysis(view.chatId) || api.canRunBackground?.()===false ||
            api.isBusy?.() || !api.readiness(query)?.ready) throw Error('联动写作范围尚未就绪');
        return null;
    }
    const state=await api.prepareScope(query);
    const lease=state?.canRun && state.branch && api.acquireAnalysis({...query,branch:state.branch});
    if (!lease) throw Error('分析范围或授权尚未就绪');
    return lease;
}

function readHaroScope(api,query) {
    if (api.capabilities?.scopedTasks!==1) return api.getAnalysisSnapshot(query);
    const request={...query,purpose:'analysis'};
    const state=api.readiness(request);
    if (!state?.ready || !state.branch) throw Error('当前范围的图谱尚未核验');
    return api.getAnalysisSnapshot({...request,branch:state.branch});
}

function change(text,from,to) {
    if (text.split(from).length!==2) throw Error('RUBY 版本或脚本内容不匹配');
    return text.replace(from,()=>to);
}

export function upgradeRubyDirectory(input,output) {
    const source=resolve(input),target=resolve(output);
    if (existsSync(target) || !relative(source,target).startsWith('..')) throw Error('输出目录须为原目录之外的新路径');
    const files={};
    for (const [file,digest] of Object.entries(stock)) {
        const text=readFileSync(join(source,file),'utf8');
        if (createHash('sha256').update(text).digest('hex')!==digest) throw Error('未改动自定义或未知版本的 '+file);
        files[file]=text;
    }
    files['manifest.json']=change(files['manifest.json'],'3.1.2-haro.6','3.1.2-haro.7');
    let entry=change(files['index.js'],'onStateChange, writingStatus,','onStateChange, writingScope, writingStatus,');
    files['index.js']=change(entry,'protocol: 2, activeOutputs:', 'protocol: 2, scope: writingScope, activeOutputs:');
    let bridge=change(files['src/haro.js'],'cleanText, extractContent,','cleanText, countAiReplies, extractContent,');
    bridge=change(bridge,'status.chatId !== chatId || status.busy','status.chatId !== chatId || (status.busy && api.capabilities?.scopedTasks!==1)');
    bridge=change(bridge,'const snap = live.api.getAnalysisSnapshot({','const snap = readHaroScope(live.api,{');
    files['src/haro.js']=bridge+'\nexport '+scopeFor.toString()+'\n\nexport '+reserveHaro.toString()+'\n\n'+readHaroScope.toString()+'\n';
    let engine=change(files['src/engine.js'],'import { haroState, haroInput,','import { scopeFor, reserveHaro, haroState, haroInput,');
    engine=change(engine,'export function writingStatus() {',`export function writingScope() {
    return scopeFor(haroState(),!!config.getUi().ignoreLatestFloor,true);
}

export function writingStatus() {`);
    engine=change(engine,'automatic = false, protocol = 1','automatic = false, protocol = 1, haroLease = null');
    engine=change(engine,'return runReview(true, protocol === 2);','return runReview(true, protocol === 2, haroLease);');
    engine=change(engine,'async function runReview(writing, grounded = false) {','async function runReview(writing, grounded = false, existing = null) {');
    engine=change(engine,`    if (view.api.prepareAnalysis) {
        if (!await view.api.prepareAnalysis(view.chatId) || ctx()?.chatMetadata !== c.chatMetadata)
            throw Error('聊天已改变，请重新分析');
        if (state.running) throw Error('分析正在运行，请稍后重试');
    }
    const ignoreLatest = !!config.getUi().ignoreLatestFloor;`,`    const ignoreLatest = !!config.getUi().ignoreLatestFloor;
    const metadata = c.chatMetadata;
    const lease = await reserveHaro(view, ignoreLatest, grounded, existing);
    try {
    if (ctx()?.chatMetadata !== metadata || state.running || (lease && !lease.current()))
        throw Error('聊天已改变或已有分析运行中');`);
    engine=change(engine,`        memory.check();
        if (!reply?.trim())`,`        if ((lease && !lease.current()) || (existing && !existing.current())) throw Error('本轮授权已过期');
        memory.check();
        if (!reply?.trim())`);
    engine=change(engine,'\n}\n\nexport async function runPipeline(taskBatch)', '\n    } finally { lease?.close(); }\n}\n\nexport async function runPipeline(taskBatch)');
    engine=change(engine,`    try {
        if (haro?.error) throw new Error(haro.error);
        if (haro?.api.prepareAnalysis && (!await haro.api.prepareAnalysis(haro.chatId) ||
            ctx()?.chatMetadata !== metadataAtStart)) throw Error('聊天已改变，请重新分析');`,`    let lease;
    try {
        if (haro?.error) throw new Error(haro.error);
        if (haro) {
            lease = await reserveHaro(haro, !!config.getUi().ignoreLatestFloor);
            if (ctx()?.chatMetadata !== metadataAtStart || (lease && !lease.current())) throw Error('聊天已改变，请重新分析');
            haro.lease = lease;
        }`);
    engine=change(engine,'        state.running = false;\n        emitState();\n        // 手动流', '        state.running = false;\n        lease?.close();\n        emitState();\n        // 手动流');
    files['src/engine.js']=engine;
    files['src/haro.js']=change(files['src/haro.js'],'const current = ctx();\n        const live = haroState(current);',
        "if (view.lease && !view.lease.current()) throw Error('分析请求已过期');\n        const current = ctx();\n        const live = haroState(current);");
    mkdirSync(target,{recursive:true});
    for(const file of ['src','style.css','tools','README.md']) if(existsSync(join(source,file))) cpSync(join(source,file),join(target,file),{recursive:true});
    for(const [file,text] of Object.entries(files)) writeFileSync(join(target,file),text);
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    if(process.argv.length!==4) throw Error('指定 RUBY 3.1.2-haro.6 源目录与新输出目录');
    upgradeRubyDirectory(process.argv[2],process.argv[3]);
}
