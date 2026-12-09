import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {route} from '../src/brain.mjs';
import {readCapacity} from '../src/capacity.mjs';
import {learningMeta} from '../src/learning.mjs';
import {launch} from '../src/runtime.mjs';
import {Store} from '../src/store.mjs';

const now=Date.now();
const reset=now+30*60_000;
const retryAt=new Date(reset).toISOString();
const task={id:'task_defer',function:'coding',minStrength:2,contextTokens:100,waitUntil:retryAt};
const profile={allowedFunctions:['coding'],functions:{coding:['a','b','c']},
  defaultWorkloads:{coding:'routine'},workloads:{coding:{routine:['a','b','c']}},
  capacityReserve:.1,providerCapacity:{codex:.1,claude:.8,antigravity:.8},providerResets:{codex:reset}};
const a={id:'a',agent:'codex',modelId:'host-a',hostVerified:true,available:true,quota:10,costMicros:5,
  capabilities:['coding'],strength:2,contextTokens:1000};
const b={...a,id:'b',agent:'claude',modelId:'host-b'};
const c={...a,id:'c',agent:'antigravity',modelId:'host-c'};
const limits={micros:100,calls:10,taskCalls:3,messagesPerTask:2};
const deferred={status:'deferred',retryAt,provider:'codex',modelId:'a',reason:'provider at or below reserve'};

test('defers at the reserve when the reset is at or before waitUntil',()=>{
  assert.deepEqual(route(task,profile,[a],limits),deferred);
  assert.deepEqual(route({...task,waitUntil:new Date(reset+1).toISOString()},profile,[a],limits),deferred);
});

test('uses normal routing when the deadline is absent or the reset is out of range or unknown',()=>{
  const baseline=route({...task,waitUntil:undefined},profile,[a,b],limits);
  assert.equal(baseline.model.id,'b');
  assert.deepEqual(route({...task,waitUntil:new Date(reset-1).toISOString()},profile,[a,b],limits),baseline);
  for(const codex of [now-1,undefined]){
    assert.deepEqual(route(task,{...profile,providerResets:{codex}},[a,b],limits),baseline);
  }
});

test('invalid waitUntil values throw',()=>{
  for(const waitUntil of [null,reset,'tomorrow','11/29/2026','2026-11-29T15:30:00','2026-02-30T15:30:00Z']){
    assert.throws(()=>route({...task,waitUntil},profile,[a,b],limits),/Invalid waitUntil/);
  }
});

test('only models that pass all other gates can defer',()=>{
  for(const override of [{available:false},{premium:true},{quota:0},{costMicros:101},{capabilities:[]},
    {strength:1},{contextTokens:99},{hostVerified:false},{modelId:'REPLACE_WITH_HOST_ID'}]){
    assert.equal(route(task,profile,[{...a,...override},b],limits).model.id,'b',JSON.stringify(override));
  }
  assert.equal(route(task,{...profile,functions:{coding:['b']}},[a,b],limits).model.id,'b');
  assert.equal(route({...task,localOnly:true},profile,[a,{...b,local:true}],limits).model.id,'b');
  assert.equal(route(task,{...profile,allowedFunctions:[]},[a,b],limits).reason,'authority');
  assert.equal(route(task,profile,[a,b],{...limits,calls:0}).reason,'budget');
});

test('deferral beats a lower tier and lets a same-tier peer run',()=>{
  for(const learning of [{enabled:false},{enabled:true}]){
    const configured={...profile,learning};
    assert.deepEqual(route(task,configured,[a,b],limits),deferred);
    const peers={...configured,workloads:{coding:{routine:[['a','b'],'c']}}};
    assert.equal(route(task,peers,[a,b,c],limits).model.id,'b');
  }
});

test('uses the earliest reset in the best capacity-skipped tier',()=>{
  const configured={...profile,providerCapacity:{codex:.1,claude:0,antigravity:0},
    providerResets:{codex:reset,claude:reset-1,antigravity:reset-2},
    workloads:{coding:{routine:[['a','b'],'c']}}};
  assert.deepEqual(route(task,configured,[a,b,c],limits),{
    ...deferred,provider:'claude',modelId:'b',retryAt:new Date(reset-1).toISOString(),
  });
  const late={...configured,providerResets:{...configured.providerResets,codex:reset+1,claude:reset+1}};
  assert.equal(route(task,late,[a,b,c],limits).status,'blocked');
});

test('a model skipped by estimated drain can defer',()=>{
  const configured={...profile,providerCapacity:{...profile.providerCapacity,codex:.4}};
  const records=[.2,.3,.4].map(quotaFraction=>({kind:'worker',status:'settled',actualMicros:0,
    learning:learningMeta(task,configured,a,'test'),outcome:{success:true,quotaFraction}}));
  assert.deepEqual(route(task,configured,[a,b],limits,null,{records}),{
    ...deferred,reason:'estimated drain reaches provider reserve',
  });
});

test('capacity reports resets only for limiting, counted live windows',async()=>{
  const read=async()=>({result:{rateLimits:{
    codex:{status:'ok',session:{usedPercent:10,resetsAt:reset},weekly:{usedPercent:95,resetsAt:reset+1}},
    claude:{status:'ok',session:{usedPercent:100,resetsAt:reset-60*60_000},weekly:{usedPercent:50,resetsAt:reset+2}},
    antigravity:{status:'ok',updatedAt:now-2*60*60_000,session:{usedPercent:95,resetsAt:reset}},
  }}});
  const all=await readCapacity(read,{});
  assert.deepEqual(all,{codex:.05,claude:.5,antigravity:.25,resets:{codex:reset+1,claude:reset+2}});
  const session=await readCapacity(read,{capacityWindows:['session']});
  // Weekly counts even when only the session window is selected.
  assert.deepEqual(session,all);
});

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'brain-defer-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('live deferral makes no reservation or launch runner calls',async t=>{
  const store=new Store(join(fixture(t),'ledger.json'),limits);
  const runner=t.mock.fn(()=>{throw Error('Unexpected Orca call');});
  assert.deepEqual(await launch({task,profile,registry:[a,b],store,live:true,runner}),{...deferred,employeeId:'default'});
  assert.equal(runner.mock.callCount(),0);
  assert.equal(existsSync(store.path),false);
});

test('paid advice cannot leave a deferred launch with a decision reservation',async t=>{
  const store=new Store(join(fixture(t),'ledger.json'),limits);
  const peers={...profile,workloads:{coding:{routine:[['a','b'],'c']}},minConfidence:.85};
  const runner=async args=>args[0]==='status'?{}:{dispatchId:'ctx_c',launch:{effective:{model:c.modelId}}};
  const fetcher=async()=>({ok:true,json:async()=>({answers:{route:{type:'choice',choice:'m1',confidence:.9}}})});
  const result=await launch({task:{...task,cloudDecisionAllowed:true,publicSummary:'Public task'},profile:peers,
    registry:[a,b,c],store,live:true,runner,jev:{enabled:true,key:'test',costMicros:1,quota:3,fetcher}});
  assert.equal(result.status,'dispatched');
  assert.equal(result.modelId,'c');
  assert.deepEqual(store.snapshot().records.map(({kind})=>kind),['decision','worker']);
});

test('CLI launch --live reads reset data and defers without calling the dispatch runner',{skip:process.platform==='win32'},t=>{
  const dir=fixture(t);
  const configPath=join(dir,'config.json'),taskPath=join(dir,'task.json');
  const statePath=join(dir,'ledger.json'),orcaPath=join(dir,'fake-orca'),callsPath=join(dir,'calls.jsonl');
  const {providerCapacity,providerResets,...configured}=profile;
  writeFileSync(configPath,JSON.stringify({profile:configured,registry:[a,b],limits,statePath}));
  writeFileSync(taskPath,JSON.stringify(task));
  const rateLimits={codex:{status:'ok',session:{usedPercent:95,resetsAt:reset}}};
  writeFileSync(orcaPath,`#!/usr/bin/env node
const {appendFileSync}=require('node:fs');
appendFileSync(${JSON.stringify(callsPath)},JSON.stringify(process.argv.slice(2))+${JSON.stringify('\n')});
console.log(${JSON.stringify(JSON.stringify({result:{rateLimits}}))});
`,{mode:0o755});
  const result=spawnSync(process.execPath,['src/cli.mjs','launch',configPath,taskPath,'--live'],{
    encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:orcaPath},
  });
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{...deferred,employeeId:'default',capacity:{codex:.05,claude:.25,antigravity:.25,resets:{codex:reset}}});
  assert.deepEqual(readFileSync(callsPath,'utf8').trim().split('\n').map(line=>JSON.parse(line)),[['account','list','--json']]);
  assert.equal(existsSync(statePath),false);
});


test('explicit exclusions never defer and are validated',()=>{
  const excluded={...profile,excludedProviders:['codex']};
  assert.equal(route(task,excluded,[a,b],limits).model.id,'b');
  assert.equal(route(task,excluded,[a],limits).status,'blocked');
  for(const value of [null,'codex',[123],['unknown']]) assert.throws(()=>route(task,{...profile,excludedProviders:value},[a,b],limits),/Invalid excluded providers/);
  assert.deepEqual(route(task,profile,[a],limits),deferred);
});

test('CLI preserves manual zero as an exclusion through live capacity merging',{skip:process.platform==='win32'},t=>{
  const dir=fixture(t), configPath=join(dir,'config.json'), taskPath=join(dir,'task.json'), orcaPath=join(dir,'fake-orca');
  writeFileSync(configPath,JSON.stringify({profile:{...profile,providerCapacity:{codex:0}},registry:[a,b],limits,statePath:join(dir,'ledger.json')}));
  writeFileSync(taskPath,JSON.stringify(task));
  writeFileSync(orcaPath,`#!/usr/bin/env node
console.log(${JSON.stringify(JSON.stringify({result:{rateLimits:{codex:{status:'ok',session:{usedPercent:95,resetsAt:reset}}}}}))});
`,{mode:0o755});
  const result=spawnSync(process.execPath,['src/cli.mjs','route',configPath,taskPath],{encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:orcaPath}});
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).model.id,'b');
});
