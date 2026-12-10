import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Store} from '../src/store.mjs';
import {dispatchArgs,launchFlags} from '../src/brain.mjs';
import {launch,pickStart,attachPick,reconcileLaunch} from '../src/runtime.mjs';
import {failover} from '../src/failover.mjs';
import {reconcile,summarize} from '../src/discover.mjs';

const limits={micros:100,calls:9,taskCalls:5,messagesPerTask:2};
const row={id:'own',agent:'ownmodel',modelId:'set-in-agent',launchModel:false,hostVerified:true,available:true,quota:5,costMicros:20,capabilities:['coding'],strength:1,contextTokens:1000};
const normal={id:'cheap',agent:'claude',modelId:'verified',effort:'low',hostVerified:true,available:true,quota:5,costMicros:20,capabilities:['coding'],strength:1,contextTokens:1000};
const profile=(id,extra={})=>({employeeId:'e',allowedFunctions:['coding'],functions:{coding:[id]},workloads:{coding:{routine:[id]}},minConfidence:.85,...extra});
const task={id:'task_1',function:'coding',workload:'routine',minStrength:1,contextTokens:100};
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'brain-own-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return {dir,store:new Store(join(dir,'ledger'),limits)};}
const now=()=>new Date().toISOString();

test('shared flags: a launchModel:false row passes only the agent; normal rows are unchanged',()=>{
  assert.deepEqual(launchFlags(row),['--agent','ownmodel']);
  assert.deepEqual(launchFlags(normal),['--agent','claude','--model','verified','--effort','low']);
  assert.deepEqual(launchFlags({...normal,effort:undefined}),['--agent','claude','--model','verified']);
  const args=dispatchArgs('task_1',normal,undefined,'run_1');
  assert.deepEqual(args.slice(args.indexOf('--agent')),['--agent','claude','--model','verified','--effort','low','--run','run_1','--json']);
  const own=dispatchArgs('task_1',row);
  assert.ok(!own.includes('--model')&&!own.includes('--effort'));assert.deepEqual(own.slice(-3),['--agent','ownmodel','--json']);
});

test('nonsense rows are rejected with a clear error',()=>{
  assert.throws(()=>launchFlags({...row,launchModel:'no'}),/launchModel must be true or false/);
  assert.throws(()=>dispatchArgs('task_1',{...row,launchModel:0}),/launchModel must be true or false/);
  assert.throws(()=>launchFlags({...row,effort:'low'}),/launchModel false cannot set an effort/);
  assert.deepEqual(launchFlags({...normal,launchModel:true}),launchFlags(normal));
});

test('failover command: own-model row names the agent only; normal rows keep their output',async t=>{
  const {store}=fixture(t);
  const failure=()=>({agent:'claude',failureKind:'usageLimitReached',resetsAt:new Date(Date.now()+60000).toISOString(),taskId:'task_abc',dispatchId:'ctx_'+Math.random().toString(36).slice(2)});
  const p={allowedFunctions:['coding'],functions:{coding:['own']},capacityReserve:0};
  const r=await failover({failure:failure(),profile:p,registry:[row],budget:{micros:100,calls:3},store});
  assert.match(r.command,/--retry-of ctx_\w+ --agent ownmodel$/);
  const q={allowedFunctions:['coding'],functions:{coding:['cheap']},capacityReserve:0};
  const codex={...normal,agent:'codex',modelId:'gpt-x'};
  const n=await failover({failure:failure(),profile:{...q,pin:undefined},registry:[codex],budget:{micros:100,calls:3},store});
  assert.match(n.command,/--agent codex --model gpt-x$/);
});

test('pick prints only --agent for an own-model row and the old flags for a normal row',t=>{
  const {dir}=fixture(t),run=(reg,id)=>{
    const cfg=join(dir,id+'.json');
    writeFileSync(cfg,JSON.stringify({statePath:join(dir,id+'-ledger'),limits,profile:profile(id,{liveCapacity:false}),registry:reg}));
    const x=spawnSync(process.execPath,['src/cli.mjs','pick',cfg,'routine'],{encoding:'utf8'});
    assert.equal(x.status,0,x.stderr);return x.stdout;
  };
  assert.equal(run([row],'own'),'--agent ownmodel\n');
  assert.equal(run([normal],'cheap'),'--agent claude --model verified --effort low\n');
});

const showFor=(extra,effective)=>async args=>args[1]==='worker-show'?{result:{dispatch:{id:'ctx_1',taskId:'task_9',dispatchedAt:now()},worker:{startOptions:{...extra,...(effective&&{launch:{effective,...extra.launch}})}}}}:args[0]==='status'?{}:{dispatchId:'ctx_1'};

test('launch of an own-model row skips the model check, verifies the agent, and flags the result',async t=>{
  const {store}=fixture(t),calls=[];
  const ok=await launch({task,profile:profile('own'),registry:[row],store,live:true,runner:async a=>{calls.push(a);return showFor({agent:'ownmodel'})(a);}});
  assert.equal(ok.status,'dispatched');assert.equal(ok.modelUnconfirmed,true);
  const start=calls.find(a=>a[1]==='worker-start');assert.ok(!start.includes('--model')&&!start.includes('--effort'));
  const {store:s2}=fixture(t);
  const bad=await launch({task,profile:profile('own'),registry:[row],store:s2,live:true,runner:showFor({agent:'other'})});
  assert.equal(bad.status,'unknown');
  const {store:s3}=fixture(t);
  const normalRun=await launch({task,profile:profile('cheap'),registry:[normal],store:s3,live:true,runner:showFor({},{model:'verified',effort:'low'})});
  assert.equal(normalRun.status,'dispatched');assert.equal(normalRun.modelUnconfirmed,undefined);
});

test('reconcile of an unknown own-model launch checks only the agent',async t=>{
  const {store}=fixture(t);
  const bad=await launch({task,profile:profile('own'),registry:[row],store,live:true,runner:showFor({agent:'other'})});
  assert.equal(bad.status,'unknown');
  assert.equal((await reconcileLaunch({store,registry:[row],id:bad.id,runner:showFor({launch:{agent:'other'}})})).status,'unknown');
  const ok=await reconcileLaunch({store,registry:[row],id:bad.id,runner:showFor({launch:{agent:'ownmodel'}})});
  assert.equal(ok.status,'dispatched');assert.equal(ok.modelUnconfirmed,true);
});

test('attach of an own-model pick needs no model, refuses a different agent, keeps the other checks',async t=>{
  const {store}=fixture(t),p=profile('own');
  const pick=async()=>(await pickStart({task:{id:'task_pick',function:'coding',workload:'routine',minStrength:1,contextTokens:500},profile:p,registry:[row],store,owner:'e'})).reservationId;
  const id1=await pick();
  await assert.rejects(attachPick({store,registry:[row],id:id1,dispatchId:'ctx_1',runner:showFor({agent:'someone-else'})}),/different agent/);
  assert.equal(store.snapshot().records.find(r=>r.id===id1).status,'reserved');
  await assert.rejects(attachPick({store,registry:[row],id:id1,dispatchId:'ctx_1',runner:showFor({launch:{agent:'someone-else'}})}),/different agent/);
  await assert.rejects(attachPick({store,registry:[row],id:id1,dispatchId:'ctx_1',runner:async()=>({result:{dispatch:{id:'ctx_1',taskId:'task_9',dispatchedAt:new Date(Date.now()-3600e3).toISOString()},worker:{}}})}),/before this pick/);
  const done=await attachPick({store,registry:[row],id:id1,dispatchId:'ctx_1',runner:showFor({agent:'ownmodel'})});
  assert.equal(done.modelUnconfirmed,true);assert.equal(store.snapshot().records.find(r=>r.id===id1).status,'dispatched');
  assert.equal('modelUnconfirmed' in store.snapshot().records.find(r=>r.id===id1),false,'the ledger record is unchanged');
});

test('attach of a normal row still needs the picked model',async t=>{
  const {store}=fixture(t),id=(await pickStart({task:{id:'task_pick',function:'coding',workload:'routine',minStrength:1,contextTokens:500},profile:profile('cheap'),registry:[normal],store,owner:'e'})).reservationId;
  await assert.rejects(attachPick({store,registry:[normal],id,dispatchId:'ctx_1',runner:showFor({agent:'claude'})}),/picked model/);
});

test('discover leaves own-model rows alone, does not report them missing, and hints at them',()=>{
  const catalog={agents:[{id:'ownmodel',name:'Own'}],catalogs:{ownmodel:{error:'Agent ownmodel does not support --model at launch',code:'capability_unsupported'}}};
  const {registry,report}=reconcile([row],catalog);
  assert.deepEqual(registry,[row]);assert.equal(report.missing.length,0);assert.equal(report.noModels[0].agent,'ownmodel');
  const withCatalog=reconcile([row],{agents:[{id:'ownmodel',name:'Own'}],catalogs:{ownmodel:{models:[{id:'x'}]}}});
  assert.equal(withCatalog.report.missing.length,0);assert.deepEqual(withCatalog.registry[0],row);
  assert.match(summarize(report,{written:false}).noModels[0],/launchModel": false/);
});
