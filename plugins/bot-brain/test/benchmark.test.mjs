import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../src/store.mjs';
import {observations} from '../src/learning.mjs';
import {collect} from '../src/runtime.mjs';
import {BENCHMARK_MODELS,modelPairs,planMatrix,loadTasks,runBenchmark,benchmarkCommand,passingTests,regressionCount,cleanEnv,ADAPTERS} from '../src/benchmark.mjs';

const example=JSON.parse(readFileSync(new URL('../config/runtime.example.json',import.meta.url),'utf8'));
const limits={micros:1e9,calls:100,taskCalls:12,messagesPerTask:2};
const model=(id,extra={})=>({id,agent:'claude',modelId:id,effort:'low',hostVerified:true,available:true,quota:20,costMicros:100,capabilities:['coding'],strength:1,contextTokens:1000,...extra});
const profile={learning:{enabled:true}};
function temp(t){const dir=mkdtempSync(join(tmpdir(),'brain-bench-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}

// A tiny real repository: a base commit with a missing feature, and a reference commit with its test.
function project(t){
  const dir=temp(t),repo=join(dir,'repo');
  const git=(...args)=>execFileSync('git',['-C',repo,'-c','user.name=t','-c','user.email=t@localhost','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{encoding:'utf8',env:cleanEnv()}).trim();
  const write=(path,text)=>writeFileSync(join(repo,path),text);
  mkdirSync(join(repo,'test'),{recursive:true});mkdirSync(join(repo,'benchmarks'));
  git('init','-q');
  write('math.mjs','export const one=()=>1;\n');
  write('test/one.test.mjs',"import test from 'node:test';import assert from 'node:assert/strict';import {one} from '../math.mjs';test('one',()=>assert.equal(one(),1));\n");
  git('add','-A');git('commit','-qm','base');
  const base=git('rev-parse','HEAD');
  write('math.mjs','export const one=()=>1;\nexport const two=()=>2;\n');
  write('test/two.test.mjs',"import test from 'node:test';import assert from 'node:assert/strict';import * as m from '../math.mjs';test('two',()=>assert.equal(m.two(),2));\n");
  git('add','-A');git('commit','-qm','two');
  const tasks=join(repo,'benchmarks','tasks.json');
  writeFileSync(tasks,JSON.stringify({repo:'..',tasks:[{id:'add-two',workload:'routine',base,reference:git('rev-parse','HEAD'),prompt:'add two',
    acceptance:{files:['test/two.test.mjs'],command:['node','--test','test/two.test.mjs']},regression:{command:['node','--test','--test-reporter=tap'],restore:['test']}}]}));
  return {dir,repo,tasks:loadTasks(tasks),tasksPath:tasks,git};
}
const good=async({dir})=>{writeFileSync(join(dir,'math.mjs'),'export const one=()=>1;\nexport const two=()=>2;\n');return {tokens:{input:7,output:3,total:10},reportedCostMicros:50};};

test('every requested model name is checked against the config',()=>{
  assert.deepEqual(modelPairs(example.registry).unsupported,[]);
  const {pairs,unsupported}=modelPairs(example.registry,[...BENCHMARK_MODELS,'gpt-9']);
  assert.deepEqual(unsupported,['gpt-9']);
  assert.ok(pairs.every(p=>p.effort));
  assert.deepEqual(pairs.filter(p=>p.name==='haiku').map(p=>p.effort).sort(),['high','low','max','medium','xhigh']);
  assert.equal(modelPairs([model('hydrogen-high',{effort:undefined})],['hydrogen']).pairs[0].effort,'high');
});

test('effort caps limit a model; premium needs a reason; live needs verified hosts',()=>{
  const registry=[model('opus-5.5-low',{premium:true}),model('opus-5.5-medium',{effort:'medium',premium:true}),model('fable-5.2-high',{effort:'high',premium:true}),model('haiku-low',{hostVerified:false})];
  const tasks=[{id:'r',workload:'routine'},{id:'t',workload:'tiny'},{id:'c',workload:'complex'}];
  const models=['opus','fable','haiku'];
  const ids=m=>m.runs.map(r=>r.pair.model.id+':'+r.task.id);
  assert.deepEqual(ids(planMatrix({registry,tasks,models})),['haiku-low:r','haiku-low:t','haiku-low:c']);
  const reasoned=planMatrix({registry,tasks,models,premiumReason:'owner approved',effortCaps:{opus:'low'}});
  assert.deepEqual(ids(reasoned).filter(x=>!x.startsWith('haiku')),['opus-5.5-low:r','opus-5.5-low:t','opus-5.5-low:c','fable-5.2-high:r','fable-5.2-high:t','fable-5.2-high:c']);
  assert.ok(reasoned.skipped.some(s=>s.modelId==='opus-5.5-medium'&&s.taskId==='c'&&/effort cap: opus above low/.test(s.reason)));
  // Without a cap, a reason opens every premium entry.
  assert.ok(ids(planMatrix({registry,tasks,models,premiumReason:'owner approved'})).includes('opus-5.5-medium:c'));
  assert.ok(!ids(planMatrix({registry,tasks,models,live:true})).length);
});

test('a run records verified success, time, tokens, cost per success, interventions and regressions',async t=>{
  const {dir,tasks,git}=project(t),store=new Store(join(dir,'ledger'),limits);
  // Breaks the old test and tries to hide it by deleting the test file.
  const breaks=async({dir:work})=>{writeFileSync(join(work,'math.mjs'),'export const one=()=>0;\nexport const two=()=>2;\n');rmSync(join(work,'test'),{recursive:true});return {};};
  const registry=[model('good-low'),model('breaks-low'),model('lazy-low'),model('down-low')];
  const workers={'good-low':good,'breaks-low':breaks,'lazy-low':async()=>({}),'down-low':async()=>({error:'quota exhausted'})};
  const runs=registry.map(m=>({pair:{name:m.id,model:m,effort:'low'},task:tasks[0]}));
  const result=await runBenchmark({runs,store,profile,outDir:join(dir,'out'),worker:x=>workers[x.model.id](x)});
  const by=id=>store.snapshot().records.find(r=>r.modelId===id);
  const o=by('good-low').outcome;
  assert.deepEqual([o.success,o.regressionsIntroduced,o.humanInterventionCount,o.tokens.total,o.costPerSuccessMicros,o.costPerSuccessBasis],[true,0,0,10,50,'provider-reported']);
  assert.ok(o.durationMs>=0);assert.ok(by('good-low').verifiedAt);
  assert.match(readFileSync(join(dir,'out','add-two--good-low','change.patch'),'utf8'),/two/);
  assert.deepEqual([by('breaks-low').outcome.success,by('breaks-low').outcome.regressionsIntroduced],[true,1]);
  assert.deepEqual([by('lazy-low').outcome.success,by('lazy-low').outcome.costPerSuccessMicros],[false,null]);
  assert.equal(by('down-low').status,'settled');assert.equal(by('down-low').outcome,undefined);
  assert.equal(observations(store.snapshot()).length,3);
  assert.equal(result.pairs.find(p=>p.modelId==='down-low').errors,1);
  assert.ok(existsSync(join(dir,'out','report.json')));
  // The source repository gained no worktrees or commits.
  assert.equal(git('worktree','list').split('\n').length,1);assert.equal(git('status','--porcelain','--','math.mjs','test'),'');
});

test('each run has its own worktree without the reference history; a timeout is a failure',async t=>{
  const {dir,tasks}=project(t),store=new Store(join(dir,'ledger'),limits),seen=[];
  const m=model('x-low'),second={...tasks[0],id:'again'};
  const worker=async({dir:work})=>{
    seen.push(work);
    assert.equal(execFileSync('git',['-C',work,'log','--all','--format=%s'],{encoding:'utf8',env:cleanEnv()}).trim(),'benchmark base');
    assert.equal(existsSync(join(work,'test','two.test.mjs')),false);
    await good({dir:work});return {timedOut:true};
  };
  await runBenchmark({runs:[tasks[0],second].map(task=>({pair:{model:m},task})),store,profile,outDir:join(dir,'out'),worker});
  assert.equal(new Set(seen).size,2);assert.ok(seen.every(d=>!existsSync(d)));
  assert.deepEqual(store.snapshot().records.map(r=>r.outcome.success),[false,false]);
});

test('git variables inherited from a hook never redirect the benchmark to that repository',async t=>{
  const {dir,tasks,git}=project(t),decoy=project(t),store=new Store(join(dir,'ledger'),limits);
  const state=()=>[decoy.git('rev-parse','HEAD'),decoy.git('config','--get','core.bare'),decoy.git('status','--porcelain'),git('rev-parse','HEAD')];
  const before=state(),saved={GIT_DIR:process.env.GIT_DIR,GIT_INDEX_FILE:process.env.GIT_INDEX_FILE};
  t.after(()=>{for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;});
  process.env.GIT_DIR=join(decoy.repo,'.git');process.env.GIT_INDEX_FILE=join(decoy.repo,'.git','index');
  await runBenchmark({runs:[{pair:{model:model('x-low')},task:tasks[0]}],store,profile,outDir:join(dir,'out'),worker:good});
  assert.equal(store.snapshot().records[0].outcome.success,true);
  assert.deepEqual(state(),before);
});

test('an errored pair stops, a provider at its reserve is skipped, and limits are checked up front',async t=>{
  const {dir,tasks}=project(t),m=model('x-low'),runs=[tasks[0],{...tasks[0],id:'again'}].map(task=>({pair:{model:m},task}));
  let calls=0;
  const failing=async()=>{calls++;throw Error('auth failed');};
  const store=new Store(join(dir,'ledger'),limits);
  const a=await runBenchmark({runs,store,profile,outDir:join(dir,'a'),worker:failing});
  assert.equal(calls,1);assert.match(a.skipped[0].reason,/auth failed/);
  const readAccounts=async()=>({result:{rateLimits:{claude:{status:'ok',session:{usedPercent:95}}}}});
  const b=await runBenchmark({runs,store,profile:{...profile,capacityReserve:.1},outDir:join(dir,'b'),worker:failing,readAccounts});
  assert.equal(calls,1);assert.equal(b.skipped.length,2);
  const small=new Store(join(dir,'small'),{...limits,calls:1});
  await assert.rejects(runBenchmark({runs,store:small,profile,outDir:join(dir,'c'),worker:failing}),/Ledger limits/);
  assert.equal(small.snapshot().records.length,0);
});

test('command: dry run by default, live needs confirmation, fake results stay out of the real ledger',async t=>{
  const {dir,tasksPath}=project(t),statePath=join(dir,'real-ledger');
  const config={statePath,limits,profile,registry:[model('haiku-low')]};
  const dry=await benchmarkCommand({config,args:['--tasks',tasksPath]});
  assert.match(dry.status,/^dry run/);assert.equal(dry.runs,1);assert.ok(dry.unsupported.includes('neon'));
  assert.equal(existsSync(statePath),false);
  await assert.rejects(benchmarkCommand({config,args:['--tasks',tasksPath,'--live']}),/--confirmed/);
  await assert.rejects(benchmarkCommand({config,args:['--tasks',tasksPath,'--fake','x.mjs']}),/--ledger/);
  await assert.rejects(benchmarkCommand({config,args:['--tasks',tasksPath,'--fake','x.mjs','--ledger',statePath]}),/--ledger/);
  const script=join(dir,'fake.mjs');
  writeFileSync(script,"import {writeFileSync} from 'node:fs';writeFileSync('math.mjs','export const one=()=>1;export const two=()=>2;');console.log(JSON.stringify({tokens:{input:1,output:1,total:2}}));");
  const out=await benchmarkCommand({config,args:['--tasks',tasksPath,'--fake',script,'--ledger',join(dir,'fake-ledger'),'--out',join(dir,'out')]});
  assert.equal(out.pairs[0].successes,1);assert.equal(out.pairs[0].costPerSuccessBasis,'estimate');assert.equal(out.pairs[0].costPerSuccessMicros,100);
  assert.equal(existsSync(statePath),false);
  const checked=await benchmarkCommand({config,args:['--tasks',tasksPath,'--check']});
  assert.equal(checked.tasks[0].ok,true);
});

test('the example tasks file is valid, a tasks file is required, and collect leaves unfinished benchmark runs alone',async t=>{
  assert.equal(loadTasks(new URL('../benchmarks/tasks.example.json',import.meta.url).pathname).length,1);
  assert.throws(()=>loadTasks(),/--tasks/);
  const store=new Store(join(temp(t),'ledger'),limits);
  store.reserve({id:'r',taskId:'bench_1',modelId:'m',micros:1,quota:2,provider:'claude',source:'benchmark'});
  store.mark('r','dispatched','bench_r');
  const x=await collect({store,runner:()=>{throw Error('no Orca call')}});
  assert.match(x.pending[0].reason,/benchmark/);
});

test('test output parsing, worker environment and provider output parsing',()=>{
  const before=passingTests('ok 1 - a\n    ok 1 - b\nok 2 - b\nnot ok 3 - c\nok 4 - d # SKIP\n');
  assert.deepEqual([...before],[['a',1],['b',2]]);
  assert.equal(regressionCount(before,passingTests('ok 1 - b\nok 2 - new')),2);
  assert.deepEqual(cleanEnv({PATH:'p',ORCA_X:'1',CLAUDECODE:'1',CLAUDE_CODE_ENTRYPOINT:'x',CLAUDE_CODE_OAUTH_TOKEN:'k',GIT_DIR:'g',GIT_INDEX_FILE:'i',ANTHROPIC_API_KEY:'k',OPENAI_API_KEY:'k',NODE_TEST_CONTEXT:'c'}),{PATH:'p',CLAUDE_CODE_OAUTH_TOKEN:'k'});
  const claude=ADAPTERS.claude.parse({code:0,stdout:JSON.stringify({type:'result',subtype:'success',is_error:false,total_cost_usd:.0125,usage:{input_tokens:1,cache_creation_input_tokens:2,cache_read_input_tokens:3,output_tokens:4},permission_denials:[{}]})});
  assert.deepEqual(claude,{tokens:{input:6,output:4,total:10,cachedInput:3},reportedCostMicros:12500,permissionDenials:1});
  assert.ok(ADAPTERS.claude.parse({code:1,stdout:JSON.stringify({type:'result',is_error:true,result:'limit reached'})}).error);
  const codex=ADAPTERS.codex.parse({code:0,stdout:'{"type":"turn.completed","usage":{"input_tokens":5,"cached_input_tokens":2,"output_tokens":1}}\n'});
  assert.deepEqual(codex.tokens,{input:5,output:1,total:6,cachedInput:2});
  assert.ok(ADAPTERS.codex.parse({code:1,stdout:'{"type":"turn.failed","error":{"message":"no"}}'}).error);
  assert.ok(ADAPTERS.antigravity.parse({code:1,stdout:''}).error);
});
