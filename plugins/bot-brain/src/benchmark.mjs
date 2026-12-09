// Runs the same real project tasks across model/effort pairs, each in an isolated git worktree,
// checks them with hidden acceptance tests, and records the results as verified ledger outcomes.
// Dry run is the default; live workers spend plan quota and need --live --confirmed.
import {execFile,spawn} from 'node:child_process';
import {promisify,parseArgs} from 'node:util';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync,cpSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,resolve,isAbsolute,normalize} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Store,employeeCap,whenUnlocked} from './store.mjs';
import {isHostVerified,opusAboveLow} from './brain.mjs';
import {learningMeta} from './learning.mjs';
import {usageSnapshot,sessionDrain} from './runtime.mjs';
import {readCapacity} from './capacity.mjs';
import {providersOf} from './providers.mjs';
import {quotaBlock,noteQuotaError,withAntigravityUsage} from './quota.mjs';

const exec=promisify(execFile);
export const BENCHMARK_MODELS=['astra','terra','luna','fable','opus','sonnet','haiku','hydrogen','neon'];
const EFFORTS=['low','medium','high','xhigh','max'];
const HARD_WORKLOADS=['complex','debugging','rescue'];
const EMPLOYEE='benchmark';
const defaultTasks=join(dirname(fileURLToPath(import.meta.url)),'..','benchmarks','tasks.json');

// Match a requested model name against the configured registry; efforts are whatever the registry lists.
export function modelPairs(registry,names=BENCHMARK_MODELS){
  const pairs=[],unsupported=[];
  for(const name of names){
    const found=registry.filter(m=>m.id===name||m.id.startsWith(name+'-'));
    if(!found.length)unsupported.push(name);
    for(const model of found)pairs.push({name,model,effort:model.effort??EFFORTS.find(e=>model.id.endsWith('-'+e))??null});
  }
  return {pairs,unsupported};
}

// Why a pair may not run a task, or null. Live runs also need host-verified settings.
export function skipReason({name,model,effort},task,{premiumReason,live=false}={}){
  if(opusAboveLow({...model,effort}))return 'Opus runs at low effort only (owner cap)';
  const restricted=/opus|fable/i.test(`${name} ${model.id} ${model.modelId}`)&&effort!=='low';
  if(restricted&&!HARD_WORKLOADS.includes(task.workload))return 'Opus and Fable at medium effort or higher never run routine work';
  if((restricted||model.premium===true)&&!premiumReason)return 'premium entry needs --premium-reason';
  if(live&&!isHostVerified(model))return 'host model ID not verified in config';
  if(!['claude','codex','antigravity'].includes(model.agent)&&live)return 'no headless adapter for agent '+model.agent;
  return null;
}

export function planMatrix({registry,tasks,models,efforts,premiumReason,live}){
  const {pairs,unsupported}=modelPairs(registry,models);
  const runs=[],skipped=[];
  for(const pair of pairs){
    if(efforts&&!efforts.includes(pair.effort))continue;
    for(const task of tasks){
      const reason=skipReason(pair,task,{premiumReason,live});
      if(reason)skipped.push({modelId:pair.model.id,taskId:task.id,reason});else runs.push({pair,task});
    }
  }
  return {runs,skipped,unsupported};
}

// Refuse before spending anything if the whole matrix cannot be recorded within the ledger limits.
export function limitProblems(runs,store){
  const state=store.snapshot(),limits=store.limits,problems=[];
  const over=(what,need,have)=>{if(need>have)problems.push(`${what}: needs ${need}, ${Math.max(0,have)} left`);};
  over('calls',runs.length,limits.calls-state.calls);
  over('benchmark employee calls',runs.length,employeeCap(limits,EMPLOYEE)-state.records.filter(r=>r.employeeId===EMPLOYEE).length);
  over('spend micros',runs.reduce((sum,r)=>sum+r.pair.model.costMicros,0),limits.micros-state.spent);
  if(limits.taskCalls<1)problems.push('taskCalls is zero');
  for(const model of new Set(runs.map(r=>r.pair.model)))
    over('quota for '+model.id,runs.filter(r=>r.pair.model===model).length,model.quota-state.records.filter(r=>r.modelId===model.id).length);
  for(const [provider,cap] of Object.entries(limits.providerCalls??{}))
    over('provider calls for '+provider,runs.filter(r=>r.pair.model.agent===provider).length,cap-state.records.filter(r=>r.kind==='worker'&&r.provider===provider).length);
  return problems;
}

const safePath=p=>typeof p==='string'&&p&&!isAbsolute(p)&&!normalize(p).startsWith('..');
export function loadTasks(path=defaultTasks){
  const {tasks}=JSON.parse(readFileSync(path,'utf8'));
  const strings=v=>Array.isArray(v)&&v.length>0&&v.every(x=>typeof x==='string'&&x);
  const commit=v=>typeof v==='string'&&/^[0-9a-f]{7,40}$/.test(v);
  if(!Array.isArray(tasks)||!tasks.length||new Set(tasks.map(t=>t.id)).size!==tasks.length||tasks.some(t=>
    !/^[a-z0-9-]{1,60}$/.test(t.id)||typeof t.prompt!=='string'||!t.prompt||typeof t.workload!=='string'||
    !commit(t.base)||!commit(t.reference)||
    !strings(t.acceptance?.files)||!t.acceptance.files.every(safePath)||!strings(t.acceptance.command)||
    !strings(t.regression?.command)||!strings(t.regression.restore)||!t.regression.restore.every(safePath)))throw Error('Invalid benchmark tasks file');
  const repo=resolve(dirname(path),JSON.parse(readFileSync(path,'utf8')).repo??'..');
  return tasks.map(t=>({function:'coding',...t,repo}));
}

// Child processes must not inherit git's repository variables (set inside hooks, they would redirect
// every git command here to that repository), the caller's Orca identity, nested-agent markers,
// test-runner context or API keys (which would bill cash instead of the plan).
export function cleanEnv(env=process.env){
  return Object.fromEntries(Object.entries(env).filter(([k])=>
    !k.startsWith('GIT_')&&!k.startsWith('ORCA_')&&k!=='CLAUDECODE'&&(!k.startsWith('CLAUDE_CODE_')||k==='CLAUDE_CODE_OAUTH_TOKEN')&&
    !['NODE_TEST_CONTEXT','ANTHROPIC_API_KEY','OPENAI_API_KEY'].includes(k)));
}

// Run one command in its own process group so a timeout also stops its children.
export function runProcess(command,args,{cwd,input,timeoutMs,env=cleanEnv()}){
  return new Promise(done=>{
    const child=spawn(command,args,{cwd,env,detached:true,stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='',timedOut=false;
    const keep=(text,chunk)=>(text+chunk).slice(-8*1024*1024);
    const kill=()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}};
    const timer=setTimeout(()=>{timedOut=true;kill();},timeoutMs);
    child.stdout.on('data',c=>{stdout=keep(stdout,c);});
    child.stderr.on('data',c=>{stderr=keep(stderr,c);});
    child.stdin.on('error',()=>{});
    child.on('error',e=>{clearTimeout(timer);done({code:null,stdout,stderr:e.message,timedOut,failedToStart:true});});
    child.on('exit',()=>kill());
    child.on('close',code=>{clearTimeout(timer);done({code,stdout,stderr,timedOut});});
    child.stdin.end(input??'');
  });
}

const number=v=>Number.isSafeInteger(v)&&v>=0?v:0;
const jsonLines=text=>text.split('\n').flatMap(line=>{try{const x=JSON.parse(line);return x&&typeof x==='object'?[x]:[];}catch{return [];}});
const tokens=(input,output,cachedInput)=>input+output>0?{input,output,total:input+output,...(cachedInput===undefined?{}:{cachedInput})}:undefined;

// Headless provider CLIs. `error` means the run says nothing about the model (auth, quota, crash).
export const ADAPTERS={
  claude:{
    command:(model,prompt)=>({command:'claude',input:prompt,args:['-p','--model',model.modelId,...(model.effort?['--effort',model.effort]:[]),
      '--output-format','json','--setting-sources','project','--strict-mcp-config','--no-session-persistence','--permission-mode','acceptEdits',
      '--allowedTools','Read,Edit,Write,Glob,Grep,Bash(node --test:*),Bash(npm test:*),Bash(ls:*)']}),
    parse({stdout,code}){
      const x=jsonLines(stdout).findLast(x=>x.type==='result');
      if(!x)return {error:'No result from claude (exit '+code+')'};
      if(x.is_error&&x.subtype!=='error_max_turns')return {error:String(x.result??x.subtype).slice(0,300)};
      const u=x.usage??{},cached=number(u.cache_read_input_tokens);
      return {tokens:tokens(number(u.input_tokens)+number(u.cache_creation_input_tokens)+cached,number(u.output_tokens),cached),
        reportedCostMicros:Number.isFinite(x.total_cost_usd)?Math.round(x.total_cost_usd*1e6):undefined,
        permissionDenials:Array.isArray(x.permission_denials)?x.permission_denials.length:undefined};
    },
  },
  codex:{
    command:(model,prompt,dir)=>({command:'codex',input:prompt,args:['exec','--json','--ephemeral','--ignore-user-config','--sandbox','workspace-write',
      '-C',dir,'-m',model.modelId,...(model.effort?['-c',`model_reasoning_effort="${model.effort}"`]:[]),'-']}),
    parse({stdout,code}){
      const events=jsonLines(stdout),turns=events.filter(e=>e.type==='turn.completed');
      const failed=events.findLast(e=>e.type==='turn.failed'||e.type==='error');
      if(!turns.length||code!==0)return {error:String(failed?.error?.message??failed?.message??'No completed turn from codex (exit '+code+')').slice(0,300)};
      const sum=key=>turns.reduce((n,e)=>n+number(e.usage?.[key]),0);
      return {tokens:tokens(sum('input_tokens'),sum('output_tokens'),sum('cached_input_tokens'))};
    },
  },
  antigravity:{
    command:(model,prompt)=>({command:'agy',args:['--model',model.modelId,...(model.effort?['--effort',model.effort]:[]),
      '--output-format','json','--mode','accept-edits','--sandbox','--print',prompt]}),
    parse({stdout,code}){
      let x;try{x=JSON.parse(stdout);}catch{}
      if(code!==0||!x||x.error)return {error:String(x?.error?.message??x?.error??'No result from agy (exit '+code+')').slice(0,300)};
      const u=x.usage??{};
      return {tokens:tokens(number(u.input_tokens??u.inputTokens),number(u.output_tokens??u.outputTokens))};
    },
  },
};

export async function liveWorker({model,prompt,dir,timeoutMs}){
  const adapter=ADAPTERS[model.agent],{command,args,input}=adapter.command(model,prompt,dir);
  const run=await runProcess(command,args,{cwd:dir,input,timeoutMs});
  // Running out of time is the model's failure, not an infrastructure error.
  if(run.timedOut)return {timedOut:true,log:run.stdout+run.stderr};
  const parsed=run.failedToStart?{error:'Cannot start '+command+': '+run.stderr}:adapter.parse(run);
  return {...parsed,log:run.stdout+run.stderr};
}

// A stand-in worker script for testing the path without any model. It runs in the worktree with the
// prompt on stdin and may print one JSON object with tokens, reportedCostMicros or error.
export const scriptWorker=script=>async({model,task,prompt,dir,timeoutMs})=>{
  const run=await runProcess(process.execPath,[resolve(script)],{cwd:dir,input:prompt,timeoutMs,
    env:{...cleanEnv(),BENCH_MODEL:model.id,BENCH_TASK:task.id,BENCH_REPO:task.repo,BENCH_REFERENCE:task.reference}});
  if(run.timedOut)return {timedOut:true,log:run.stdout+run.stderr};
  if(run.code!==0)return {error:'Fake worker exit '+run.code,log:run.stdout+run.stderr};
  return {...jsonLines(run.stdout).at(-1),log:run.stdout+run.stderr};
};

const git=async(cwd,...args)=>(await exec('git',['-c','core.hooksPath=/dev/null',...args],{cwd,env:cleanEnv(),maxBuffer:32*1024*1024})).stdout;
const identity=['-c','user.name=benchmark','-c','user.email=benchmark@localhost','-c','commit.gpgsign=false'];
async function extract(repo,commit,dest,paths=[]){
  const archive=join(dest,'..',`${randomUUID()}.tar`);
  mkdirSync(dest,{recursive:true});
  await git(repo,'archive','--format=tar','-o',archive,commit,'--',...paths);
  try{await exec('tar',['-xf',archive,'-C',dest]);}finally{rmSync(archive,{force:true});}
}

// A one-commit copy of the base tree. Worktrees come from this copy, so a worker cannot read
// the reference solution from history or touch the real repository's refs.
async function snapshotTask(task,root){
  const source=join(root,task.id,'source'),hidden=join(root,task.id,'hidden');
  await extract(task.repo,task.base,source);
  await git(source,'init','-q');
  await git(source,'add','-A','-f');
  await git(source,...identity,'commit','-q','-m','benchmark base');
  await extract(task.repo,task.base,hidden,task.regression.restore);
  await extract(task.repo,task.reference,hidden,task.acceptance.files);
  return {source,hidden};
}

// Count passing test names in TAP output.
export function passingTests(tap){
  const passed=new Map();
  for(const line of tap.split('\n')){
    const m=/^\s*ok \d+ - (.*?)(\s+# (SKIP|TODO).*)?$/i.exec(line);
    if(m&&!m[2])passed.set(m[1],(passed.get(m[1])??0)+1);
  }
  return passed;
}
export function regressionCount(before,after){
  return [...before].reduce((sum,[name,n])=>sum+Math.max(0,n-(after.get(name)??0)),0);
}

// Put the trusted tests back (workers cannot weaken them), add the hidden ones, then run both checks.
async function evaluate(task,hidden,dir,timeoutMs){
  for(const path of [...task.regression.restore,...task.acceptance.files])rmSync(join(dir,path),{recursive:true,force:true});
  cpSync(hidden,dir,{recursive:true});
  const run=async([command,...args])=>runProcess(command,args,{cwd:dir,timeoutMs});
  const acceptance=await run(task.acceptance.command),suite=await run(task.regression.command);
  return {accepted:acceptance.code===0&&!acceptance.timedOut,passed:passingTests(suite.stdout),
    log:`# acceptance exit ${acceptance.code}\n${acceptance.stdout}${acceptance.stderr}\n# regression exit ${suite.code}\n${suite.stdout}${suite.stderr}`};
}

async function inWorktree(snapshot,root,fn,keep){
  const dir=join(root,'worktrees',randomUUID().slice(0,8));
  await git(snapshot.source,'worktree','add','-q','--detach',dir,'HEAD');
  try{return await fn(dir);}
  // A worker can damage its own worktree; the temporary root is deleted afterwards either way.
  finally{if(!keep)await git(snapshot.source,'worktree','remove','--force',dir).catch(()=>rmSync(dir,{recursive:true,force:true}));}
}

async function prepare(task,root,timeoutMs){
  const snapshot=await snapshotTask(task,root);
  const base=await inWorktree(snapshot,root,dir=>evaluate(task,snapshot.hidden,dir,timeoutMs));
  if(base.accepted)throw Error(`Task ${task.id}: acceptance tests already pass at the base commit`);
  if(!base.passed.size)throw Error(`Task ${task.id}: no passing tests at the base commit; the regression command must print TAP`);
  return {...snapshot,baseline:base.passed};
}

// Validate tasks without any worker: the base must fail acceptance and the reference commit must pass cleanly.
export async function checkTasks({tasks,timeoutMs=300000}){
  const root=mkdtempSync(join(tmpdir(),'brain-bench-check-'));
  try{
    const results=[];
    for(const task of tasks){
      const prepared=await prepare(task,root,timeoutMs);
      const ref=await inWorktree(prepared,root,async dir=>{
        for(const path of task.regression.restore)rmSync(join(dir,path),{recursive:true,force:true});
        await extract(task.repo,task.reference,dir);
        return evaluate(task,prepared.hidden,dir,timeoutMs);
      });
      const regressions=regressionCount(prepared.baseline,ref.passed);
      results.push({taskId:task.id,baseFails:true,referencePasses:ref.accepted,referenceRegressions:regressions,ok:ref.accepted&&regressions===0});
    }
    return results;
  } finally {rmSync(root,{recursive:true,force:true});}
}

const total=(rows,get)=>rows.reduce((sum,r)=>sum+(get(r)??0),0);
export function summarize(rows){
  const done=rows.filter(r=>r.outcome),successes=done.filter(r=>r.outcome.success).length;
  const reported=done.length>0&&done.every(r=>r.outcome.reportedCostMicros!==undefined);
  const cost=total(done,r=>reported?r.outcome.reportedCostMicros:r.estimateMicros);
  const measured=done.filter(r=>r.outcome.tokens),quota=done.filter(r=>r.outcome.quotaFraction!==undefined);
  return {runs:rows.length,verified:done.length,errors:rows.length-done.length,successes,
    wallTimeMs:total(done,r=>r.outcome.durationMs),
    tokens:measured.length?total(measured,r=>r.outcome.tokens.total):null,tokenRuns:measured.length,
    quotaFraction:quota.length?total(quota,r=>r.outcome.quotaFraction):null,
    costPerSuccessMicros:successes?Math.round(cost/successes):null,costPerSuccessBasis:reported?'provider-reported':'estimate',
    humanInterventions:total(done,r=>r.outcome.humanInterventionCount),
    regressionsIntroduced:total(done,r=>r.outcome.regressionsIntroduced)};
}

// Why a provider must not be used now, from live plan usage against the owner's reserve.
async function providerGate(profile,provider,readAccounts,store){
  let rateLimits;
  const held=quotaBlock(store.snapshot(),provider,profile.capacityReserve);
  if(held)return {rateLimits,blocked:held.reason+' until '+new Date(held.until).toISOString()};
  if(profile.liveCapacity===false||!readAccounts)return {rateLimits};
  const capacity=await readCapacity(async()=>{const x=await readAccounts();rateLimits=x?.result?.rateLimits;return x;},profile);
  const reserve=typeof profile.capacityReserve==='number'?profile.capacityReserve:0;
  const blocked=profile.excludedProviders?.includes(provider)||capacity[provider]<=reserve;
  return {rateLimits,blocked:blocked?'provider at or below its reserve':null};
}

export async function runBenchmark({runs,store,profile,worker,outDir,premiumReason,readAccounts,timeoutMs=900000,keep=false,runId=randomUUID().slice(0,8),log=()=>{}}){
  const problems=limitProblems(runs,store);
  if(problems.length)throw Error('Ledger limits cannot hold this benchmark: '+problems.join('; '));
  const root=mkdtempSync(join(tmpdir(),'brain-bench-')),prepared=new Map(),report=[],skipped=[];
  mkdirSync(outDir,{recursive:true,mode:0o700});
  try{
    // Validate every task before the first worker starts.
    for(const task of new Set(runs.map(r=>r.task)))prepared.set(task.id,await prepare(task,root,timeoutMs));
    for(const model of new Set(runs.map(r=>r.pair.model))){
      const rows=[];let broken=null;
      for(const {task} of runs.filter(r=>r.pair.model===model)){
        const gate=broken?{blocked:'earlier run for this pair errored: '+broken}:await providerGate(profile,model.agent,readAccounts,store);
        if(gate.blocked){skipped.push({modelId:model.id,taskId:task.id,reason:gate.blocked});continue;}
        const snapshot=prepared.get(task.id),id=randomUUID(),name=`${task.id}--${model.id}`;
        const evidence=join(outDir,name);mkdirSync(evidence,{recursive:true});
        log(`${name}: starting`);
        await inWorktree(snapshot,root,async dir=>{
          await whenUnlocked(()=>store.reserve({id,taskId:`bench_${runId}_${name}`,modelId:model.id,micros:model.costMicros,quota:model.quota,
            employeeId:EMPLOYEE,provider:model.agent,source:'benchmark',
            learning:learningMeta(task,profile,model,'benchmark'),
            escalationReason:model.premium===true?premiumReason:undefined,usageAtLaunch:usageSnapshot(gate.rateLimits,model.agent)}));
          await whenUnlocked(()=>store.mark(id,'dispatched','bench_'+id));
          const prompt=`${task.prompt}\n\nWork only inside the current directory. Do not commit, push or contact anyone. Hidden acceptance tests will check your change, and the existing tests must keep passing. Finish without asking questions.`;
          const started=Date.now();
          let result;
          try{result=await worker({model,task,prompt,dir,timeoutMs});}
          catch(e){result={error:String(e.message).slice(0,300)};}
          const durationMs=Date.now()-started;
          writeFileSync(join(evidence,'worker.log'),result.log??'');
          const after=await providerGate(profile,model.agent,readAccounts,store).catch(()=>({}));
          const usageAtSettle=usageSnapshot(after.rateLimits,model.agent);
          await whenUnlocked(()=>store.settle(id,model.costMicros));
          await whenUnlocked(()=>store.update(s=>{const r=s.records.find(r=>r.id===id);r.costBasis='estimate';r.settledAt=new Date().toISOString();if(usageAtSettle)r.usageAtSettle=usageAtSettle;}));
          const row={id,modelId:model.id,effort:model.effort??null,taskId:task.id,estimateMicros:model.costMicros};
          // Settled without an outcome, a run teaches the router nothing.
          const unverified=error=>{rows.push({...row,error});log(`${name}: error, not verified: ${error}`);};
          if(result.error){
            await noteQuotaError(store,model.agent,result.error+'\n'+(result.log??''),'benchmark '+name);
            broken=result.error;unverified(result.error);
          } else {
            let checked;
            try{
              await git(dir,'add','-A');
              writeFileSync(join(evidence,'change.patch'),await git(dir,'diff','--no-ext-diff','--src-prefix=a/','--dst-prefix=b/','--cached','HEAD'));
              checked=await evaluate(task,snapshot.hidden,dir,timeoutMs);
            }catch(e){unverified('Could not check the result: '+String(e.message).slice(0,300));return;}
            writeFileSync(join(evidence,'tests.log'),checked.log);
            const regressions=regressionCount(snapshot.baseline,checked.passed),success=checked.accepted&&!result.timedOut;
            const record=store.snapshot().records.find(r=>r.id===id);
            // Orca reports whole percentages, so no visible increase means unmeasured, not free.
            const quotaFraction=sessionDrain(record)||undefined;
            const verified=await whenUnlocked(()=>store.verify(id,{success,durationMs,regressionsIntroduced:regressions,
              // Headless workers get no human help; refused permission requests are listed in worker.log.
              humanInterventionCount:0,tokens:result.tokens,reportedCostMicros:result.reportedCostMicros,quotaFraction,
              evidenceRef:`benchmark ${runId} ${name} base ${task.base}: acceptance ${checked.accepted?'passed':'failed'}${result.timedOut?', worker timed out':''}, ${regressions} regressions; ${evidence}`.slice(0,1000)}));
            rows.push({...row,outcome:verified.outcome,permissionDenials:result.permissionDenials});
            log(`${name}: ${success?'passed':'failed'}, ${regressions} regressions, ${Math.round(durationMs/1000)}s`);
          }
        },keep);
      }
      if(!rows.length)continue;
      const summary=summarize(rows);
      await whenUnlocked(()=>store.setCostPerSuccess(rows.map(r=>r.id),summary.costPerSuccessMicros,summary.costPerSuccessBasis));
      report.push({modelId:model.id,effort:model.effort??null,...summary,results:rows});
      writeFileSync(join(outDir,'report.json'),JSON.stringify({runId,pairs:report,skipped},null,2));
    }
  } finally {if(!keep)rmSync(root,{recursive:true,force:true});}
  return {runId,outDir,ledger:store.path,...(keep?{worktrees:root}:{}),pairs:report.map(({results,...x})=>x),skipped};
}

const USAGE='benchmark <config> [--tasks file] [--task ids] [--models names] [--efforts levels] [--premium-reason text] [--check | --live --confirmed | --fake script --ledger path] [--out dir] [--timeout-minutes n] [--keep]';
export async function benchmarkCommand({config,args,readAccounts}){
  const text={type:'string'},flag={type:'boolean'};
  let values;
  try{({values}=parseArgs({args,options:{tasks:text,task:text,models:text,efforts:text,'premium-reason':text,check:flag,live:flag,confirmed:flag,fake:text,ledger:text,out:text,'timeout-minutes':text,keep:flag}}));}
  catch(e){throw Error(e.message+'\nUsage: '+USAGE);}
  const list=v=>v?.split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
  if([values.check,values.live,values.fake].filter(Boolean).length>1)throw Error('Choose one of --check, --live or --fake');
  let tasks=loadTasks(values.tasks);
  const wanted=list(values.task);
  if(wanted){
    if(wanted.some(id=>!tasks.some(t=>t.id===id)))throw Error('Unknown benchmark task');
    tasks=tasks.filter(t=>wanted.includes(t.id));
  }
  const timeoutMs=Number(values['timeout-minutes']??15)*60000;
  if(!(timeoutMs>0&&timeoutMs<=2**31-1))throw Error('Invalid timeout');
  if(values.check){
    const checks=await checkTasks({tasks,timeoutMs});
    if(checks.some(c=>!c.ok))process.exitCode=1;
    return {tasks:checks};
  }
  const premiumReason=values['premium-reason']?.trim();
  if(premiumReason?.length>500)throw Error('Invalid premium reason');
  // A fake worker's results must never reach the ledger that trains routing.
  const statePath=values.ledger??config.statePath;
  if(values.fake&&(!values.ledger||resolve(values.ledger)===resolve(config.statePath)))throw Error('--fake needs --ledger pointing somewhere other than the configured ledger');
  if(values.live&&!values.confirmed)throw Error('Live benchmarks spend plan quota; add --confirmed once the owner has approved this matrix');
  const store=new Store(statePath,config.limits,{providers:providersOf(config.registry)});
  const matrix=planMatrix({registry:config.registry,tasks,models:list(values.models),efforts:list(values.efforts),premiumReason,live:Boolean(values.live)});
  if(!values.live&&!values.fake){
    const notVerified=matrix.runs.filter(r=>!isHostVerified(r.pair.model)).map(r=>r.pair.model.id);
    return {status:'dry run: no workers started, ledger untouched',tasks:tasks.map(t=>t.id),runs:matrix.runs.length,
      pairs:[...new Set(matrix.runs.map(r=>r.pair.model.id))],unsupported:matrix.unsupported,notHostVerified:[...new Set(notVerified)],
      skipped:matrix.skipped,limitProblems:limitProblems(matrix.runs,store)};
  }
  if(!matrix.runs.length)return {status:'nothing to run',unsupported:matrix.unsupported,skipped:matrix.skipped};
  const runId=randomUUID().slice(0,8);
  const result=await runBenchmark({runs:matrix.runs,store,profile:config.profile,premiumReason,timeoutMs,keep:values.keep,runId,
    worker:values.fake?scriptWorker(values.fake):liveWorker,readAccounts:values.live?readAccounts:undefined,
    outDir:resolve(values.out??join(dirname(store.path),'benchmarks',runId)),log:line=>console.error(line)});
  return {...result,unsupported:matrix.unsupported,skipped:[...matrix.skipped,...result.skipped]};
}
