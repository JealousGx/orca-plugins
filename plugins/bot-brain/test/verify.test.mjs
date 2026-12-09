import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {launch,collect,verifyOutcome,orcaTime} from '../src/runtime.mjs';
import {observations} from '../src/learning.mjs';

const limits={micros:100,calls:5,taskCalls:3,messagesPerTask:2};
const profile={employeeId:'e',allowedFunctions:['research'],functions:{research:['cheap']},minConfidence:.85,learning:{enabled:true}};
const registry=[{id:'cheap',agent:'claude',modelId:'verified',effort:'medium',hostVerified:true,available:true,quota:3,costMicros:20,capabilities:['research'],strength:1,contextTokens:1000}];
const task={id:'task_1',runId:'run_1',function:'research',minStrength:1,contextTokens:100};
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'brain-verify-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return new Store(join(dir,'ledger'),limits);}
// A fake Orca whose worker finished 52 s after dispatch and reported success through worker_done.
function orca(){
  return async args=>{
    if(args[0]==='status')return {};
    if(args[1]==='worker-start')return {dispatchId:'ctx_1',launch:{effective:{model:'verified',effort:'medium'}}};
    if(args[1]==='worker-show')return {result:{dispatch:{id:'ctx_1',taskId:'task_1',runId:'run_1',status:'completed',dispatchedAt:'2026-11-28 12:31:30',completedAt:'2026-11-28T12:32:22.458Z'},worker:{agentTerminalHandle:'agent_1'}}};
    if(args[1]==='task-list')return {result:{tasks:[{id:'task_1',status:'completed',result:JSON.stringify({provenance:'worker_report',outcome:'succeeded',messageId:'msg_1',reportedBy:'agent_1',subject:'done',body:'tests pass'})}]}};
    throw Error('Unexpected '+args[1]);
  };
}
async function collected(t){
  const store=fixture(t),runner=orca();
  const x=await launch({task,profile,registry,store,live:true,runner});
  assert.equal(x.status,'dispatched');
  assert.equal((await collect({store,runner})).settled.length,1);
  return {store,runner,id:x.id};
}

test('Orca zone-less times are read as UTC',()=>{
  assert.equal(orcaTime('2026-11-28 12:31:30'),Date.parse('2026-11-28T12:31:30Z'));
  assert.equal(orcaTime('2026-11-28T12:32:22.458Z'),Date.parse('2026-11-28T12:32:22.458Z'));
  assert.ok(Number.isNaN(orcaTime(undefined)));
});

test('a worker report alone never feeds learning; a coordinator verification does, once',async t=>{
  const {store,runner,id}=await collected(t);
  assert.equal(observations(store.snapshot()).length,0);
  const r=await verifyOutcome({store,runner,input:{id,success:true,evidenceRef:'PR #15 merged; coordinator npm test 59/59'}});
  assert.equal(r.outcome.success,true);
  assert.equal(r.outcome.durationMs,52458);
  assert.ok(r.verifiedAt);
  assert.equal(observations(store.snapshot()).length,1);
  await assert.rejects(verifyOutcome({store,runner,input:{id,success:false,evidenceRef:'second try'}}),/Already verified/);
});

test('the coordinator can record a failure the worker reported as success',async t=>{
  const {store,runner,id}=await collected(t);
  const r=await verifyOutcome({store,runner,input:{id,success:false,durationMs:1000,evidenceRef:'tests failed on main after merge',humanIntervention:true}});
  assert.equal(r.outcome.success,false);assert.equal(r.outcome.durationMs,1000);assert.equal(r.outcome.humanIntervention,true);
  assert.equal(r.report.outcome,'succeeded');
});

test('verification is refused without evidence, for unknown or unconfirmed launches, and before settlement',async t=>{
  const {store,runner,id}=await collected(t);
  await assert.rejects(verifyOutcome({store,runner,input:{id,success:true,evidenceRef:''}}),/Invalid verified outcome/);
  await assert.rejects(verifyOutcome({store,runner,input:{id:'nope',success:true,evidenceRef:'x'}}),/Unknown reservation/);
  await assert.rejects(verifyOutcome({store,runner,input:{success:true,evidenceRef:'x'}}),/reservation id/);
  // An unknown launch that was settled by hand (no confirmed dispatch) cannot be verified.
  const s2=fixture(t);
  const bad=await launch({task,profile,registry,store:s2,live:true,runner:async a=>a[0]==='status'?{}:a[1]==='worker-start'?{dispatchId:'ctx_9',launch:{effective:{model:'wrong',effort:'medium'}}}:{}});
  assert.equal(bad.status,'unknown');
  s2.settle(bad.id,0);
  await assert.rejects(verifyOutcome({store:s2,runner,input:{id:bad.id,success:true,durationMs:1,evidenceRef:'x'}}),/confirmed/);
  // A dispatched worker that has not been settled yet cannot be verified.
  const s3=fixture(t);
  const live=await launch({task,profile,registry,store:s3,live:true,runner:orca()});
  await assert.rejects(verifyOutcome({store:s3,runner,input:{id:live.id,success:true,durationMs:1,evidenceRef:'x'}}),/confirmed/);
});
