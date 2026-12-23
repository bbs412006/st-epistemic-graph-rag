import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';

const root = fileURLToPath(new URL('.', import.meta.url));
const tasks = {
  continuation: '完整段续写、提示过滤和分支备份',
  branch: '连续游玩、重抽、编辑、继续生成和重新载入',
  gaps: '人物补缺、智能补缺、归档和撤销授权',
  mixed: 'RUBY 同楼公开与私密事实、写作建议复用',
  ruby: 'RUBY 授权、分析时序、切换发言人和重生成对照',
  preset: '三红折叠、遮蔽、切档、抽签和配置迁移',
  knowledge: '角色视角、群聊、继续生成和发言人切换',
};
const usage = [
  '完整验收包内直接运行 node run.mjs，或指定自己的源码和预设',
  'node run.mjs --haro ../st-epistemic-graph-rag --ruby ../RUBY --preset ../TRANS-AM-v1.5.0.9-haro.json',
  '可选参数 --only '+Object.keys(tasks).join(',')+'   --verbose',
  '指定 --only 可选一个或多个组，用英文逗号分隔。mixed 是 RUBY 的混合楼层测试。',
  '退出码 0 表示所选场景均通过验收。详情见 README.md。',
].join('\n');
async function main() {
  const {values:args} = parseArgs({options: {
    haro:{type:'string'},ruby:{type:'string'},preset:{type:'string'},only:{type:'string'},
    verbose:{type:'boolean',short:'v'},help:{type:'boolean',short:'h'},
  }});
  if (args.help) { console.log(usage); return; }
  // The downloadable kit contains only the code and test preset needed here.
  // Repo users can point the same runner at independent checkouts.
  const inputs = path.join(root,'inputs');
  if (fs.existsSync(inputs)) {
    args.haro ??= path.join(inputs,'st-epistemic-graph-rag');
    args.ruby ??= path.join(inputs,'RUBY');
    args.preset ??= path.join(inputs,'TRANS-AM-v1.5.0.9-haro.json');
  }
  if (Number(process.versions.node.split('.')[0])<24) throw Error('请使用 Node.js 24 或更高版本。');
  const groups = args.only === undefined ? Object.keys(tasks) : [...new Set(args.only.split(',').map(v=>v.trim()))];
  for (const key of groups) if (!Object.hasOwn(tasks,key)) throw Error('不支持的分组 '+key);
  const env={};
  // The child only needs paths and a few operating system settings. Do not inherit API credentials or NODE_OPTIONS.
  for (const name of ['SystemRoot','WINDIR','TEMP','TMP','TMPDIR','LANG','LC_ALL']) if (process.env[name]) env[name]=process.env[name];
  function input(name,files) {
    if (!args[name]) throw Error('缺少 --'+name);
    const full = path.resolve(args[name]);
    for (const file of files) {
      const target=file ? path.join(full,file) : full;
      if (!fs.statSync(target,{throwIfNoEntry:false})?.isFile()) throw Error('文件不存在 '+target);
    }
    return full;
  }
  env.HARO_DIR=input('haro',['index.js','backfill.js','long_term_graph_rag.js']);
  if (groups.some(g=>g==='mixed'||g==='ruby')) env.RUBY_DIR=input('ruby',['src/engine.js','src/haro.js','src/ai.js']);
  let presetVersion;
  if (groups.some(g=>g!=='branch'&&g!=='gaps')) {
    env.TRANSAM_FILE=input('preset',['']);
    presetVersion=JSON.parse(fs.readFileSync(env.TRANSAM_FILE,'utf8').replace(/^\uFEFF/,'')).extensions.transam_console.presetVersion;
    const digest=createHash('sha256').update(fs.readFileSync(env.TRANSAM_FILE)).digest('hex');
    console.log('输入预设 SHA-256 为 '+digest);
    if (![
      '5e2cd5738ff4d5f79f03d405e89fc4fcd3b706a677f9f2066ac3c6663a9467ef', // P27
      'af1bacf2c0863ee32bbfe0904093d45b86a41700d0ff2bacca2bf5e564e90233', // P33
      '9870b0641fbf7fe2f21a0ba362c051c15aef4bc4d9f1cc67332bc7393a6268eb', // P34
      'e5842ddd0918c18b92f57c2346a8924cb33f5f968bba67d724cb7854c1b5b19c', // P35
      '90822c275034122a323b0104397a6934249bfecbfea15ece583aa6d04c13bf79', // P35 rebuilt from 1.5.1.16
      '8654be8a5d0536d59ccd2a49d4ef614b42a392e650f890f361f9cf3f1db6f0a4', // 1.6.0.18-haro prior to tier fix
      '1a9b7d4f06135e25ef0ca066627f49c5d4b7be151475d2116c32e2e24d216c4c', // 1.6.0.18-haro P36
      '9546991589b4a41982e89abd89326d91fc465b9d4d6258d9e519de9a61fe7916', // 1.6.0.18-haro with scoped task checks
      '493b01f0e90fa1f6fe7c34dc36d0e377e6c9978fac017952aceb24d8c0e6008b', // P36 memory quality (3.2.1)
      '23e54c09702f790992bb2483f0a87a02df9e21f9bf25d21b917edee53380c566', // P36 with narrator POV and role grants (3.2)
      '82d7e898edcc404b617fe3571a85b3b072bc05cc0b1712985a6befa119c4cdef', // P36 with unified protagonist (3.0.3 / 3.1.0)
      '74a5daabd37eb393134f016e82169f4a3cb15244b21920c704ce7093373a6de1', // P36 with per-character evidence (3.0.0)
      '89c25a836189709514f65dc8c054d9f3fdf63387b322bbeda56e4f1f28790223', // P36 automatic fact routing (2.6.0)
      '2f389a880b516c9ffba544ca469a6c083c4e4ce9abc8882b6648b7a5ffbc04d9', // P36 with fact importance and entity roles (2.4.0)
      '5c56c91c4d30f8c8d2c57bde50c55b1a1b2c00d61b72352b027283a0b50df514', // P36 with quoted grant and narrative rules (2.3.0)
      '16fd5882b0cd76b0d9293a79f976a92023a9b99a14670f8a21cbcafe91aa89da', // 1.6.0.18-haro with 2.1.0 role fields
    ].includes(digest)) {
      console.warn('预设与实测版本字节不同。请确认脚本内容和顺序未变。');
    }
  }
  const manifest = path.join(env.HARO_DIR, 'manifest.json');
  const version = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest,'utf8')).version : '开发版';
  console.log('验收版本为'+['哈啰 '+version,env.RUBY_DIR && 'RUBY',presetVersion && '三红 '+presetVersion+'-haro'].filter(Boolean).join('、')+'。');
  let passed=0;
  for(const group of groups) {
    const work=fs.mkdtempSync(path.join(root,'.run-'));
    try {
      const source=path.join(root,group==='mixed'?'ruby':group);
      for (const name of fs.readdirSync(source)) if (/\.[cm]?js$/.test(name)) fs.copyFileSync(path.join(source,name),path.join(work,name));
      async function execute(file, options={}) {
        const outfile=path.join(work,options.output||'stdout.txt');
        const errfile=path.join(work,'stderr.txt');
        const out=fs.openSync(outfile,'w');
        const err=fs.openSync(errfile,'w');
        let status;
        try {
          status=await new Promise((resolve,reject)=>{
            const child=spawn(process.execPath,[file],{
              cwd:work,env:{...env,...options.env},stdio:['ignore',out,err],timeout:90_000,
            });
            child.once('error',reject);
            child.once('close',(code,signal)=>resolve(code??signal));
          });
        } finally {
          fs.closeSync(out);
          fs.closeSync(err);
        }
        const output=fs.readFileSync(outfile,'utf8');
        const errors=fs.readFileSync(errfile,'utf8');
        if(args.verbose) {
          console.log('--- '+group+'/'+file+' ---');
          process.stdout.write(output);
          process.stderr.write(errors);
        }
        if(status!==0) {
          if(!args.verbose) process.stderr.write((errors||output).slice(-2500));
          throw Error(file+' 退出码 '+status);
        }
      }
      switch(group) {
        case 'continuation': await execute('verify.mjs');break;
        case 'branch':
          await execute('walk.mjs',{output:'walk.jsonl'});
          await execute('walk.mjs',{env:{EXACT_WINDOW:'1'},output:'exact.jsonl'});
          await execute('verify.mjs');break;
        case 'gaps': await execute('verify.mjs');break;
        case 'mixed': await execute('mixed.mjs');break;
        case 'ruby': await execute('controls.mjs');await execute('ux.mjs');break;
        case 'preset': await execute('inspect.mjs');break;
        case 'knowledge': await execute('run.mjs');await execute('check.mjs');break;
      }
      console.log('[验收通过] '+group+'  '+tasks[group]);
      passed++;
    } catch (error) {
      console.error('[验收或执行失败] '+group+'  '+error.message);
    } finally {
      fs.rmSync(work,{recursive:true,force:true});
    }
  }
  console.log('验收通过组数 '+passed+' / '+groups.length);
  if (passed!==groups.length) process.exitCode=1;
}
try { await main(); } catch(error) { console.error(error.message+'\n'+usage); process.exitCode=2; }
