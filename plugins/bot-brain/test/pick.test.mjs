import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile,execFileSync,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {Store} from '../src/store.mjs';
import {pickStart,attachPick,collect,verifyOutcome} from '../src/runtime.mjs';
import {observations,modelIdentity} from '../src/learning.mjs';

const limits={micros:100,calls:5,taskCalls:3,messagesPerTask:2};
const profile={employeeId:'e',allowedFunctions:['coding'],functions:{coding:['cheap']},workloads:{coding:{routine:['cheap']}},minConfidence:.85,learning:{enabled:true}};
const registry=[{id:'cheap',agent:'claude',modelId:'verified',effort:'low',hostVerified:true,available:true,quota:3,costMicros:20,capabilities:['coding'],strength:1,contextTokens:1000}];
const task={id:'task_pick',function:'coding',workload:'routine',minStrength:1,contextTokens:500};
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'brain-pick-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return {dir,store:new Store(join(dir,'ledger'),limits)};}
const now=()=>new Date().toISOString();
function orca({model='verified',effort='low',dispatchedAt=now(),worktreeId}={}){
  return async args=>{
    if(args[1]==='worker-show')return {result:{dispatch:{id:'ctx_1',taskId:'task_9',runId:'run_1',status:'completed',dispatchedAt,completedAt:new Date(Date.parse(dispatchedAt)+5000).toISOString()},worker:{worktreeId,agentTerminalHandle:'agent_1',startOptions:{launch:{effective:{model,effort}}}}}};
    if(args[1]==='task-list')return {result:{tasks:[{id:'task_9',status:'completed',result:JSON.stringify({provenance:'worker_report',outcome:'succeeded',messageId:'m',reportedBy:'agent_1',subject:'s',body:'b'})}]}};
    throw Error('Unexpected '+args[1]);
  };
}

test('a pick start is reserved, attached, collected and only then verified',async t=>{
  const {store}=fixture(t),runner=orca();
  const picked=await pickStart({task,profile,registry,store,owner:'e'});
  let r=store.snapshot().records[0];
  assert.equal(r.id,picked.reservationId);assert.equal(r.status,'reserved');assert.equal(r.source,'pick');assert.equal(r.learning.reason,'cold-start preference');
  assert.equal(observations(store.snapshot()).length,0);
  // Unattached picks are never settled, and do not block the next pick.
  assert.match((await collect({store,owner:'e',runner:()=>{throw Error('no Orca call')}})).pending[0].reason,/not attached/);
  const second=await pickStart({task,profile,registry,store,owner:'e'});
  await attachPick({store,registry,id:picked.reservationId,dispatchId:'ctx_1',runner});
  r=store.snapshot().records[0];
  assert.equal(r.status,'dispatched');assert.equal(r.taskId,'task_9');assert.equal(r.outcome,undefined);
  await assert.rejects(attachPick({store,registry,id:second.reservationId,dispatchId:'ctx_1',runner}),/already recorded/);
  assert.equal((await collect({store,runner,owner:'e'})).settled.length,1);
  assert.equal(observations(store.snapshot()).length,0,'a settled but unchecked start is not a success');
  await verifyOutcome({store,runner,input:{id:r.id,success:true,regressionsIntroduced:2,evidenceRef:'PR merged'}});
  const [seen]=observations(store.snapshot());
  assert.equal(seen.outcome.durationMs,5000);assert.equal(seen.outcome.regressionsIntroduced,2);
});

test('attach refuses a different model, a higher effort, an older dispatch and a bad ID',async t=>{
  const {store}=fixture(t);
  const {reservationId:id}=await pickStart({task,profile,registry,store});
  for(const [runner,pattern] of [[orca({model:'other'}),/picked model/],[orca({effort:'high'}),/ran effort high.*reserved effort low/],[orca({dispatchedAt:'2020-01-01T00:00:00Z'}),/before this pick/]])
    await assert.rejects(attachPick({store,registry,id,dispatchId:'ctx_1',runner}),pattern);
  await assert.rejects(attachPick({store,registry,id,dispatchId:'--x',runner:orca()}),/Invalid dispatch/);
  assert.equal(store.snapshot().records[0].status,'reserved');
});

test('attach records the lower effort Orca ran, with the picked model kept and noted',async t=>{
  const {store}=fixture(t);
  const pair=[{...registry[0],id:'pro-medium',effort:'medium',costMicros:40},{...registry[0],id:'pro-low',effort:'low',costMicros:20}];
  const pickProfile={...profile,functions:{coding:['pro-medium']},workloads:{coding:{routine:['pro-medium']}}};
  const {reservationId:id}=await pickStart({task,profile:pickProfile,registry:pair,store});
  assert.equal(store.snapshot().spent,40);
  await attachPick({store,registry:pair,id,dispatchId:'ctx_1',runner:orca({effort:'low'})});
  const s=store.snapshot(),r=s.records[0];
  assert.equal(r.status,'dispatched');assert.equal(r.dispatchId,'ctx_1');
  assert.equal(r.pickedModelId,'pro-medium');
  assert.equal(r.modelId,'pro-low');
  assert.equal(r.micros,20);assert.equal(s.spent,20);
  assert.equal(r.learning.identity,modelIdentity(pair[1]));
  assert.match(r.effortNote,/reserved pro-medium.*ran.*effort low/);
});

test('attach refuses a lower effort the registry has no entry for, and leaves the pick reserved',async t=>{
  const {store}=fixture(t);
  const pair=[{...registry[0],id:'pro-medium',effort:'medium',costMicros:40}];
  const pickProfile={...profile,functions:{coding:['pro-medium']},workloads:{coding:{routine:['pro-medium']}}};
  const {reservationId:id}=await pickStart({task,profile:pickProfile,registry:pair,store});
  await assert.rejects(attachPick({store,registry:pair,id,dispatchId:'ctx_1',runner:orca({effort:'low'})}),/no low entry/);
  const r=store.snapshot().records[0];
  assert.equal(r.status,'reserved');assert.equal(r.modelId,'pro-medium');assert.equal(r.pickedModelId,undefined);
});

test('attach reads the start receipt and leaves unresolved picks reserved',async t=>{
  const {store}=fixture(t);
  const {reservationId:id}=await pickStart({task,profile,registry,store});
  const runner=async args=>{
    assert.equal(args[args.indexOf('--dispatch')+1],'ctx_1');
    return orca()(args);
  };
  for(const startReceipt of [
    {ok:false,result:{dispatchId:'ctx_1'}},
    {ok:true,result:{state:'failed',dispatchId:'ctx_1'}},
    {ok:true,result:{state:'outcome_unknown',dispatchId:'ctx_1'}},
    {ok:true,result:{}},
    {ok:true,result:{dispatch:{id:'ctx_1'},worker:{dispatchId:'ctx_2'}}},
  ]){
    await assert.rejects(attachPick({store,registry,id,startReceipt,runner:()=>assert.fail('Unexpected Orca lookup')}),/worker-start JSON receipt/);
    assert.equal(store.snapshot().records[0].status,'reserved');
  }
  await assert.rejects(attachPick({store,registry,id,startReceipt:{ok:true,result:{dispatchId:'ctx_1',taskId:'task_other'}},runner}),/task does not match/);
  assert.equal(store.snapshot().records[0].status,'reserved');
  const startReceipt={ok:true,result:{state:'ready',worker:{dispatchId:'ctx_1'},dispatch:{id:'ctx_1',taskId:'task_9'}}};
  const attached=await attachPick({store,registry,id,startReceipt,runner});
  assert.equal(attached.dispatchId,'ctx_1');
  assert.equal(attached.status,'dispatched');
});

test('release returns an unused pick to the budget; --no-record reserves nothing',async t=>{
  const {store}=fixture(t);
  await pickStart({task,profile,registry,store,record:false});
  assert.equal(store.snapshot().records.length,0);
  const {reservationId:id}=await pickStart({task,profile,registry,store});
  assert.throws(()=>store.rollover(),/Reconcile/);
  store.release(id);
  const s=store.snapshot();
  assert.deepEqual([s.records.length,s.calls,s.spent],[0,0,0]);
  assert.throws(()=>store.release(id),/unattached/);
});

test('pick command keeps stdout to the flags and reports the reservation on stderr',t=>{
  const {dir}=fixture(t),config=join(dir,'config.json'),statePath=join(dir,'cli-ledger');
  writeFileSync(config,JSON.stringify({statePath,limits,profile:{...profile,liveCapacity:false},registry}));
  const x=spawnSync(process.execPath,['src/cli.mjs','pick',config,'routine'],{encoding:'utf8'});
  assert.equal(x.status,0,x.stderr);
  assert.equal(x.stdout,'--agent claude --model verified --effort low\n');
  const [r]=new Store(statePath,limits).snapshot().records;
  assert.ok(x.stderr.includes(r.id));assert.match(x.stderr,/--receipt/);assert.equal(r.status,'reserved');
  assert.equal(spawnSync(process.execPath,['src/cli.mjs','release',config,r.id],{encoding:'utf8'}).status,0);
});

test('attach command accepts a concise receipt file',async t=>{
  const {dir,store}=fixture(t),config=join(dir,'config.json'),receipt=join(dir,'start.json');
  const fakeOrca=join(dir,'orca');
  const {reservationId:id}=await pickStart({task,profile,registry,store});
  writeFileSync(config,JSON.stringify({statePath:store.path,limits,registry}));
  writeFileSync(receipt,JSON.stringify({ok:true,result:{state:'ready',dispatchId:'ctx_1',taskId:'task_9'}}));
  const shown=await orca()(['orchestration','worker-show']);
  writeFileSync(fakeOrca,`#!/usr/bin/env node
const args=process.argv.slice(2);
if(args[1]!=='worker-show'||args[args.indexOf('--dispatch')+1]!=='ctx_1')process.exit(1);
console.log(${JSON.stringify(JSON.stringify(shown))});
`,{mode:0o700});
  const x=spawnSync(process.execPath,['src/cli.mjs','attach',config,id,'--receipt',receipt],{
    encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:fakeOrca},
  });
  assert.equal(x.status,0,x.stderr);
  assert.equal(JSON.parse(x.stdout).dispatchId,'ctx_1');
  assert.equal(store.snapshot().records[0].status,'dispatched');
});

test('a pick followed by attach or release leaves no open reservation',async t=>{
  const {store}=fixture(t),open=()=>store.snapshot().records.filter(r=>r.status==='reserved');
  const started=await pickStart({task,profile,registry,store});
  await attachPick({store,registry,id:started.reservationId,dispatchId:'ctx_1',runner:orca()});
  assert.deepEqual(open(),[]);
  const unused=await pickStart({task,profile,registry,store});
  assert.equal(open().length,1);
  store.release(unused.reservationId);
  assert.deepEqual(open(),[]);
  assert.deepEqual(store.snapshot().records.map(r=>[r.id,r.status]),[[started.reservationId,'dispatched']]);
});

// Pick names come from the config: functions from allowedFunctions, workloads from each function's workload table.
const namesProfile={...profile,allowedFunctions:['coding','verification'],functions:{coding:['cheap'],verification:['checker']},workloads:{coding:{routine:['cheap']},verification:{critical:['checker']},planning:{routine:['checker']}}};
const namesRegistry=[...registry,{id:'checker',agent:'claude',modelId:'verified-check',effort:'high',hostVerified:true,available:true,quota:3,costMicros:20,capabilities:['verification'],strength:1,contextTokens:1000}];

const exec=promisify(execFile);
const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_')));
const git=(...args)=>execFileSync('git',args,{env:gitEnv});
function repoFixture(t){
  const {dir,store}=fixture(t),config=join(dir,'config.json');
  writeFileSync(config,JSON.stringify({statePath:store.path,limits,profile:{...namesProfile,liveCapacity:false},registry:namesRegistry}));
  function repo(name,origin){
    const path=join(dir,name);
    git('init','--quiet',path);
    if(origin)git('-C',path,'remote','add','origin',origin);
    return path;
  }
  const run=(command,...args)=>exec(process.execPath,['src/cli.mjs',command,config,...args],{timeout:10000});
  return {dir,store,repo,run};
}

test('concurrent code picks for two copies of a repo both reserve and record the repository',async t=>{
  const {store,repo,run}=repoFixture(t);
  const first=repo('first','git@github.com:example/project.git');
  const second=repo('second','https://github.com/Example/Project');
  const outcomes=await Promise.allSettled([
    run('pick','routine','coding','--repo',first,'--owner','first-bot'),
    run('pick','routine','coding','--repo',second,'--owner','second-bot'),
  ]);
  assert.deepEqual(outcomes.map(result=>result.status),['fulfilled','fulfilled']);
  const state=store.snapshot();
  assert.deepEqual([state.records.length,state.calls,state.spent],[2,2,40]);
  assert.deepEqual(state.records.map(r=>r.pickOwner).sort(),['first-bot','second-bot']);
  assert.deepEqual(state.records.map(r=>r.repoLock.origin),['github.com/example/project','github.com/example/project']);
});

test('two code workers on one repository attach from their own worktrees and keep their own dispatches',async t=>{
  const {dir,store,repo,run}=repoFixture(t);
  const project=repo('project');
  git('-C',project,'-c','user.name=Brain Tests','-c','user.email=tests@example.com','commit','--quiet','--allow-empty','-m','start');
  const worktrees={a:join(dir,'worker-a'),b:join(dir,'worker-b')};
  for(const path of Object.values(worktrees))git('-C',project,'worktree','add','--quiet','--detach',path,'HEAD');
  await run('pick','routine','coding','--repo',project,'--owner','bot-a');
  await run('pick','routine','coding','--repo',project,'--owner','bot-b');
  const [a,b]=store.snapshot().records;
  const shownIn=(n,path)=>async args=>{
    assert.equal(args[1],'worker-show');
    const dispatchId=args[args.indexOf('--dispatch')+1],at=new Date().toISOString();
    return {result:{dispatch:{id:dispatchId,taskId:'task_'+n,runId:'run_'+n,status:'completed',dispatchedAt:at,completedAt:at},
      worker:{worktreeId:'repo-id::'+path,agentTerminalHandle:'agent_'+n,startOptions:{launch:{effective:{model:'verified',effort:'low'}}}}}};
  };
  await attachPick({store,registry,id:a.id,dispatchId:'ctx_a',runner:shownIn('a',worktrees.a)});
  await attachPick({store,registry,id:b.id,dispatchId:'ctx_b',runner:shownIn('b',worktrees.b)});
  const attached=store.snapshot().records;
  assert.deepEqual(attached.map(r=>[r.status,r.dispatchId,r.taskId]),[['dispatched','ctx_a','task_a'],['dispatched','ctx_b','task_b']]);
  assert.equal(attached[0].repoLock.commonDir,attached[1].repoLock.commonDir);
});

test('attaching a code pick records the branch of its own worktree, and none when that worktree is detached',async t=>{
  const {dir,store,repo,run}=repoFixture(t);
  const project=repo('project');
  git('-C',project,'-c','user.name=Brain Tests','-c','user.email=tests@example.com','commit','--quiet','--allow-empty','-m','start');
  const worktrees={a:join(dir,'worker-a'),b:join(dir,'worker-b')};
  git('-C',project,'worktree','add','--quiet','-b','Acme/alpha',worktrees.a,'HEAD');
  git('-C',project,'worktree','add','--quiet','--detach',worktrees.b,'HEAD');
  await run('pick','routine','coding','--repo',project,'--owner','bot-a');
  await run('pick','routine','coding','--repo',project,'--owner','bot-b');
  const [a,b]=store.snapshot().records;
  const shownIn=(n,path)=>async args=>{
    const dispatchId=args[args.indexOf('--dispatch')+1],at=new Date().toISOString();
    return {result:{dispatch:{id:dispatchId,taskId:'task_'+n,runId:'run_'+n,status:'completed',dispatchedAt:at,completedAt:at},
      worker:{worktreeId:'repo-id::'+path,agentTerminalHandle:'agent_'+n,startOptions:{launch:{effective:{model:'verified',effort:'low'}}}}}};
  };
  await attachPick({store,registry,id:a.id,dispatchId:'ctx_a',runner:shownIn('a',worktrees.a)});
  await attachPick({store,registry,id:b.id,dispatchId:'ctx_b',runner:shownIn('b',worktrees.b)});
  assert.deepEqual(store.snapshot().records.map(r=>r.branch),['Acme/alpha',undefined]);
});

test('code picks on linked worktrees and other repos are all recorded; --no-record reserves nothing',async t=>{
  const {dir,store,repo,run}=repoFixture(t);
  const project=repo('project'),other=repo('other'),worktree=join(dir,'linked');
  git('-C',project,'-c','user.name=Brain Tests','-c','user.email=tests@example.com','commit','--quiet','--allow-empty','-m','start');
  git('-C',project,'worktree','add','--quiet','--detach',worktree,'HEAD');
  await run('pick','routine','--repo',project);
  await run('pick','routine','coding','--repo',worktree);
  await run('pick','critical','verification','--repo',worktree);
  await run('pick','routine','coding','--repo',worktree,'--no-record');
  await run('pick','routine','coding','--repo',other);
  const records=store.snapshot().records;
  assert.equal(store.snapshot().calls,4);
  assert.deepEqual(records.map(r=>r.pickFunction),['coding','coding','verification','coding']);
  assert.equal(records[0].repoLock.commonDir,records[1].repoLock.commonDir);
  assert.notEqual(records[0].repoLock.commonDir,records[3].repoLock.commonDir);
});

test('attaching a code pick with no repo records its repository without blocking other picks',async t=>{
  const {store,repo,run}=repoFixture(t);
  const project=repo('project'),workspace='repo-id::'+project;
  await run('pick','routine','coding','--owner','legacy-bot');
  const [first]=store.snapshot().records;
  const runner=orca({worktreeId:workspace});
  const startReceipt={ok:true,result:{state:'ready',dispatchId:'ctx_1',taskId:'task_9',workspace}};
  const attached=await attachPick({store,registry,id:first.id,startReceipt,runner});
  assert.equal(attached.status,'dispatched');
  await run('pick','routine','coding','--repo',project);
  const [attachedRecord,newPick]=store.snapshot().records;
  assert.equal(attachedRecord.repoLock.commonDir,newPick.repoLock.commonDir);
  const collected=await collect({store,runner,owner:'legacy-bot'});
  assert.equal(collected.settled.length,1);
});

test('attach refuses a different repository, but not a repository another pick already holds',async t=>{
  const {store,repo,run}=repoFixture(t);
  const project=repo('project'),other=repo('other');
  await run('pick','routine','coding','--repo',project);
  await run('pick','routine','coding');
  const [locked,legacy]=store.snapshot().records;
  const attach=(id,path)=>attachPick({store,registry,id,dispatchId:'ctx_1',runner:orca({worktreeId:'repo-id::'+path})});
  await assert.rejects(attach(locked.id,other),/does not match the repository/);
  assert.deepEqual(store.snapshot().records.map(r=>r.status),['reserved','reserved']);
  // The pick without a repo takes its repository from the workspace while the other pick still holds it.
  await attach(legacy.id,project);
  const after=store.snapshot().records;
  assert.deepEqual(after.map(r=>r.status),['reserved','dispatched']);
  assert.equal(after[1].repoLock.commonDir,after[0].repoLock.commonDir);
});

test('ledger records written with repository locks still load, and an active one blocks nothing',async t=>{
  const {store,repo,run}=repoFixture(t);
  const project=repo('project');
  await run('pick','routine','coding','--repo',project);
  // An entry from the lock era: its lock was cleared by hand, so its attach must still refuse.
  store.update(s=>{s.records[0].repoLock.clearedAt=new Date().toISOString();});
  await run('pick','routine','coding','--repo',project);
  const runner=orca({worktreeId:'repo-id::'+project});
  const [cleared,fresh]=store.snapshot().records;
  await assert.rejects(attachPick({store,registry,id:cleared.id,dispatchId:'ctx_1',runner}),/lock for this pick was cleared/);
  const shown=JSON.parse((await run('status')).stdout);
  assert.deepEqual(shown.records.map(r=>r.status),['reserved','reserved']);
  await attachPick({store,registry,id:fresh.id,dispatchId:'ctx_1',runner});
  const collected=await collect({store,runner,owner:'e'});
  assert.deepEqual(collected.settled.map(r=>r.id),[fresh.id]);
  assert.equal(store.snapshot().records[0].status,'reserved');
});

function pickCommand(t,args){
  const {dir}=fixture(t),config=join(dir,'config.json'),statePath=join(dir,'cli-ledger');
  writeFileSync(config,JSON.stringify({statePath,limits,profile:{...namesProfile,liveCapacity:false},registry:namesRegistry}));
  return {x:spawnSync(process.execPath,['src/cli.mjs','pick',config,...args],{encoding:'utf8'}),statePath};
}

test('pick refuses a function the config does not know, names the valid ones, and reserves nothing',t=>{
  const {x,statePath}=pickCommand(t,['routine','review']);
  assert.equal(x.status,1);assert.equal(x.stdout,'');
  assert.match(x.stderr,/^Unknown function "review"\. Valid functions: coding, verification$/m);
  assert.equal(existsSync(statePath),false);
});

test('pick refuses a workload its function does not define, names that function\'s workloads, and reserves nothing',t=>{
  const {x,statePath}=pickCommand(t,['routine','verification']);
  assert.equal(x.status,1);assert.equal(x.stdout,'');
  assert.match(x.stderr,/^Unknown workload "routine" for function "verification"\. Valid workloads: critical$/m);
  assert.equal(existsSync(statePath),false);
});

test('a known function the authority does not allow is still refused as authority',t=>{
  const {x,statePath}=pickCommand(t,['routine','planning']);
  assert.equal(x.status,1);assert.equal(x.stdout,'');
  assert.match(x.stderr,/^No model: authority$/m);
  assert.equal(existsSync(statePath),false);
});

test('a valid function and workload still pick their model',t=>{
  const {x,statePath}=pickCommand(t,['critical','verification','--no-record']);
  assert.equal(x.status,0,x.stderr);
  assert.equal(x.stdout,'--agent claude --model verified-check --effort high\n');
  assert.equal(existsSync(statePath),false);
});
