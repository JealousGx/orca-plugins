import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Store} from '../src/store.mjs';
import {launch,pickStart} from '../src/runtime.mjs';
import {taskDigest,checkCorpAdmission,consumeCorpAdmission} from '../src/corp-admission.mjs';
const limits={micros:100,calls:5,taskCalls:3,messagesPerTask:2};
const profile={employeeId:'manager',employees:['dev'],allowedFunctions:['research'],functions:{research:['cheap']},liveCapacity:false};
const registry=[{id:'cheap',agent:'codex',modelId:'verified',effort:'low',hostVerified:true,available:true,quota:3,costMicros:20,capabilities:['research'],strength:1,contextTokens:1000}];
const task={id:'task_1',runId:'run_1',corpOrderId:'order-1',employeeId:'dev',function:'research',minStrength:1,contextTokens:100};
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'brain-managed-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const corpAdmission={stateDir:dir},store=new Store(join(dir,'ledger'),limits);
  const path=join(dir,'order-1.json'),marker=join(dir,'.brain-admitted-order-1.json');
  const record={orderId:'order-1',stage:'launching',assignee:'dev',taskId:task.id,runId:task.runId,deadline:new Date(Date.now()+600000).toISOString(),workIdentity:{scopeType:'project',scopeId:'example',target:'x',deliverable:'y',revision:'v1'},brainTaskDigest:taskDigest(task)};
  const save=(r=record)=>writeFileSync(path,JSON.stringify(r));
  save();return {dir,corpAdmission,store,record,save,marker};
}
test('managed launch validates and consumes exact Corp intent once, even across ledgers',async t=>{
  const f=fixture(t),calls=[];
  const runner=async args=>{calls.push(args);return args[0]==='status'?{}:{dispatchId:'d1',launch:{effective:{model:'verified',effort:'low'}}};};
  const opts={task,profile,registry,store:f.store,live:true,runner,corpAdmission:f.corpAdmission};
  const x=await launch(opts);
  assert.equal(x.status,'dispatched');
  assert.equal(JSON.parse(readFileSync(f.marker)).taskId,task.id);
  f.store.settle(x.id,20);
  await assert.rejects(launch({...opts,store:new Store(join(f.dir,'second-ledger'),limits)}),/already consumed/);
  assert.equal(calls.length,2);
});
test('modified tasks, wrong employee, missing identity, expired or terminal intents fail before calls',async t=>{
  const f=fixture(t),runner=()=>assert.fail('called');
  for(const changed of [{...task,contextTokens:101},{...task,employeeId:undefined},{...task,corpOrderId:'../escape'},{...task,runId:'run_other'}]){
    await assert.rejects(launch({task:changed,profile,registry,store:f.store,live:true,runner,corpAdmission:f.corpAdmission}));
  }
  for(const changed of [{...f.record,assignee:'manager'},{...f.record,workIdentity:null},{...f.record,deadline:'2000-01-01'},{...f.record,stage:'reported'}]){
    f.save(changed);assert.throws(()=>checkCorpAdmission(f.corpAdmission,task),/does not match/);
  }
  assert.equal(f.store.snapshot().calls,0);assert.equal(existsSync(f.marker),false);
});
test('concurrent managed launches consume only one intent; failures remain consumed',async t=>{
  const f=fixture(t);let calls=0;
  const runner=async()=>{calls++;throw Error('fixture failure');};
  const opts={task,profile,registry,store:f.store,live:true,runner,corpAdmission:f.corpAdmission};
  const result=await Promise.allSettled([launch(opts),launch(opts)]);
  assert.ok(result.every(r=>r.status==='rejected'));
  assert.equal(calls,1);
  assert.throws(()=>consumeCorpAdmission(f.corpAdmission,task),/already consumed/);
});
test('managed CLI refuses pick flags, failover, benchmark and unadmitted live launch; dry route stays available',async t=>{
  const f=fixture(t),cfg=join(f.dir,'config.json'),input=join(f.dir,'task.json');
  writeFileSync(cfg,JSON.stringify({statePath:f.store.path,limits,profile,registry,corpAdmission:f.corpAdmission}));
  writeFileSync(input,JSON.stringify({...task,corpOrderId:undefined}));
  const run=(...args)=>spawnSync(process.execPath,[new URL('../src/cli.mjs',import.meta.url).pathname,...args],{encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:'/nonexistent/orca'}});
  for(const args of [['pick',cfg,'routine','research','--no-record'],['pick',cfg,'routine','research'],['failover',cfg,'missing.json'],['benchmark',cfg,'--live','--confirmed'],['launch',cfg,input,'--live']]){
    const r=run(...args);assert.notEqual(r.status,0);assert.match(r.stderr,/Managed Brain/);
  }
  const dry=run('route',cfg,input);assert.equal(dry.status,0,dry.stderr);assert.equal(JSON.parse(dry.stdout).status,'selected');
  await assert.rejects(pickStart({task,profile,registry,store:f.store,record:false,corpAdmission:f.corpAdmission}),/Managed Brain/);
  assert.equal(f.store.snapshot().calls,0);
});
