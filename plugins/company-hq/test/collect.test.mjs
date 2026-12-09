import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {launch,collect} from '../src/runtime.mjs';
import {dispatchArgs} from '../src/brain.mjs';
const limits={micros:100,calls:5,taskCalls:3,messagesPerTask:2};
const profile={employeeId:'e',allowedFunctions:['research'],functions:{research:['cheap']},minConfidence:.85};
const registry=[{id:'cheap',agent:'claude',modelId:'verified',effort:'medium',hostVerified:true,available:true,quota:3,costMicros:20,capabilities:['research'],strength:1,contextTokens:1000}];
const task={id:'task_1',runId:'run_1',function:'research',minStrength:1,contextTokens:100};
const receipt={dispatchId:'ctx_1',launch:{effective:{model:'verified',effort:'medium'}}};
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'brain-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return new Store(join(dir,'ledger'),limits);}
function orca({starts=[],start=async()=>receipt,status='completed',result={}}={}){
  return async args=>{
    if(args[0]==='status')return {};
    if(args[1]==='worker-start'){starts.push(args);return start();}
    if(args[1]==='worker-show')return {result:{dispatch:{id:'ctx_1',taskId:'task_1',runId:'run_1',status},worker:{agentTerminalHandle:'agent_1'}}};
    if(args[1]==='task-list')return {result:{tasks:[{id:'task_1',status,result:result===null?null:JSON.stringify({provenance:'worker_report',outcome:status==='failed'?'failed':'succeeded',messageId:'msg_1',reportedBy:'agent_1',subject:'done',body:'tests pass',...result})}]}};
    throw Error('Unexpected '+args[1]);
  };
}
test('run ID is passed to worker-start and validated',()=>{
  assert.deepEqual(dispatchArgs('task_1',registry[0],undefined,'run_1').slice(-3),['--run','run_1','--json']);
  assert.throws(()=>dispatchArgs('task_1',registry[0],undefined,'--on'),/run ID/);
});
test('duplicate launches, concurrent or later, start exactly one worker',async t=>{
  const store=fixture(t),starts=[],runner=orca({starts});
  const x=await Promise.allSettled([1,2,3].map(()=>launch({task,profile,registry,store,live:true,runner})));
  assert.equal(x.filter(r=>r.status==='fulfilled'&&r.value.status==='dispatched').length,1);
  await assert.rejects(launch({task,profile,registry,store,live:true,runner}),/unresolved/);
  assert.equal(starts.length,1);assert.equal(store.snapshot().calls,1);assert.equal(store.snapshot().spent,20);
});
for(const [name,start] of [['a lost receipt',async()=>{throw Error('timeout')}],['a receipt without launch proof',async()=>({})]])
test('ambiguous launch from '+name+' is neither retried nor settled',async t=>{
  const store=fixture(t),starts=[],runner=orca({starts,start});
  assert.equal((await launch({task,profile,registry,store,live:true,runner})).status,'unknown');
  await assert.rejects(launch({task,profile,registry,store,live:true,runner}),/unresolved/);
  const c=await collect({store,runner});
  assert.equal(c.settled.length,0);assert.equal(c.pending[0].status,'unknown');
  assert.equal(starts.length,1);assert.equal(store.snapshot().records[0].status,'unknown');assert.equal(store.snapshot().spent,20);
});
for(const status of ['completed','failed'])
test('collect settles a '+status+' worker once, at the labelled estimate',async t=>{
  const store=fixture(t),runner=orca({status});
  await launch({task,profile,registry,store,live:true,runner});
  const a=await collect({store,runner}),b=await collect({store,runner:()=>{throw Error('settled records need no Orca call')}});
  assert.equal(a.settled[0].report.outcome,status==='failed'?'failed':'succeeded');
  assert.equal(a.settled[0].costBasis,'estimate');assert.deepEqual(b.settled,a.settled);
  const r=store.snapshot().records[0];assert.equal(r.status,'settled');assert.equal(r.outcome,undefined);assert.equal(store.snapshot().spent,20);
});
test('collect refuses running, forged, mismatched or manual results',async t=>{
  const store=fixture(t);
  await launch({task,profile,registry,store,live:true,runner:orca()});
  for(const bad of [{status:'dispatched'},{result:null},{result:{reportedBy:'someone_else'}},{result:{provenance:'coordinator'}},{result:{outcome:'failed'}}]){
    const c=await collect({store,runner:orca(bad)});assert.equal(c.settled.length,0,JSON.stringify(bad));assert.equal(c.pending.length,1);
  }
  const c=await collect({store,runner:async()=>{throw Error('offline')}});assert.match(c.pending[0].reason,/offline/);
  assert.equal(store.snapshot().records[0].status,'dispatched');
});
