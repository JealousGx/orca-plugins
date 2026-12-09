import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {launch,broker,plan,orcaCommand,reconcileLaunch} from '../src/runtime.mjs';
import {decide} from '../src/jev.mjs';
const limits={micros:100,calls:5,taskCalls:3,messagesPerTask:2};
const profile={employeeId:'e',allowedFunctions:['research'],functions:{research:['cheap']},minConfidence:.85};
const registry=[{id:'cheap',agent:'codex',modelId:'verified',effort:'low',hostVerified:true,available:true,quota:3,costMicros:20,capabilities:['research'],strength:1,contextTokens:1000}];
const task={id:'task_1',function:'research',minStrength:1,contextTokens:100};
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'brain-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return new Store(join(dir,'ledger'),limits);}
test('dry run never invokes Orca',async t=>{const store=fixture(t);assert.equal((await launch({task,profile,registry,store,runner:()=>{throw Error('called')}})).status,'selected');assert.equal(store.snapshot().calls,0);});
test('live dispatch persists receipt and blocks duplicates',async t=>{const store=fixture(t),runner=async args=>args[0]==='status'?{}:{dispatchId:'d1',launch:{effective:{model:'verified',effort:'low'}}};const x=await launch({task,profile,registry,store,live:true,runner});assert.equal(x.status,'dispatched');await assert.rejects(launch({task,profile,registry,store,live:true,runner}),/unresolved/);store.settle(x.id,30);assert.equal(store.snapshot().spent,30);assert.throws(()=>store.settle(x.id,30));});
test('ambiguous launch is not retried',async t=>{const store=fixture(t);const runner=async args=>args[0]==='status'?{}:{launch:{effective:{model:'wrong'}}};assert.equal((await launch({task,profile,registry,store,live:true,runner})).status,'unknown');assert.equal(store.snapshot().spent,20);await assert.rejects(launch({task,profile,registry,store,live:true,runner}));});
test('unverified host model blocks before reservation',async t=>{const store=fixture(t);const result=await launch({task,profile,registry:[{...registry[0],hostVerified:false}],store,live:true,runner:()=>{throw Error('called')}});assert.equal(result.status,'blocked');assert.equal(store.snapshot().calls,0);});
test('persistent budget blocks overspending',t=>{const store=fixture(t);const r={id:'a',taskId:'t',modelId:'m',micros:90,quota:3};store.reserve(r);assert.throws(()=>store.reserve({...r,id:'b',taskId:'t2'}),/exhausted/);assert.equal(store.snapshot().spent,90);});
test('broker dedup survives restart and caps exchanges',t=>{const store=fixture(t);const m={taskId:'t',sender:'a',recipient:'b',objective:'research'};assert.equal(broker(store,m,2).status,'accepted');assert.equal(broker(new Store(store.path,limits),m,2).status,'duplicate');assert.equal(broker(store,{...m,objective:'next'},2).status,'accepted');assert.equal(broker(store,{...m,objective:'third'},2).status,'blocked');assert.throws(()=>broker(store,{...m,recipient:'@all'},2));});
test('Jev official API contract and bounded result',async()=>{const candidates=[...registry,{...registry[0],id:'other'}];const result=await decide({summary:'public task',key:'test',candidates,fetcher:async(url,opts)=>{assert.equal(url,'https://api.typesafe.ai/v1/systemone');assert.equal(JSON.parse(opts.body).questions.route.type,'choice');return {ok:true,json:async()=>({answers:{route:{type:'choice',choice:'m1',confidence:.9}}})};}});assert.deepEqual(result,{modelId:'other',confidence:.9});});
test('invalid Jev reply abstains',async()=>{assert.equal(await decide({summary:'test',key:'test',candidates:[...registry,{...registry[0],id:'other'}],fetcher:async()=>({ok:true,json:async()=>({answers:{route:{type:'choice',choice:'m99',confidence:1}}})})}),null);});

test('runtime workload candidates constrain Jev choices',async t=>{const store=fixture(t),other={...registry[0],id:'other',agent:'claude'},p={...profile,functions:{research:['cheap','other']},workloads:{research:{lookup:['cheap'],synthesis:['other']}},defaultWorkloads:{research:'lookup'}};const x=await launch({task:{...task,cloudDecisionAllowed:true,publicSummary:'public task'},profile:p,registry:[...registry,other],store,live:true,jev:{enabled:true,key:'test',costMicros:1,quota:3,fetcher:()=>{throw Error('Jev should not run')}},runner:async args=>args[0]==='status'?{}:{dispatchId:'d1',launch:{effective:{model:'verified',effort:'low'}}}});assert.equal(x.modelId,'cheap');assert.equal(store.snapshot().records.length,1);});

test('live fallback skips unverified and placeholder IDs while dry run retains hypothetical choices',async t=>{
  const store=fixture(t),p={...profile,functions:{research:['cheap','placeholder','other']}};
  const models=[{...registry[0],hostVerified:false},{...registry[0],id:'placeholder',modelId:'REPLACE_WITH_HOST_ID'},{...registry[0],id:'other',agent:'claude'}];
  const runner=async args=>args[0]==='status'?{}:{dispatchId:'d1',launch:{effective:{model:'verified',effort:'low'}}};
  assert.equal((await launch({task,profile:p,registry:models,store})).model.id,'cheap');
  assert.equal((await launch({task,profile:p,registry:models,store,live:true,runner})).modelId,'other');
});
test('employee call limit is enforced at planning before dispatch or Jev call',()=>{
  const state={spent:0,calls:1,records:[{taskId:'task_other',employeeId:'e',modelId:'other'}]};
  assert.equal(plan(task,profile,registry,state,{...limits,employeeCalls:1}).reason,'budget');
});
test('premium dispatch records the escalation reason on the ledger',async t=>{
  const store=fixture(t),premium=[{...registry[0],id:'big',premium:true}],runner=async args=>args[0]==='status'?{}:{dispatchId:'d9',launch:{effective:{model:'verified',effort:'low'}}};
  const p={...profile,functions:{research:['big']}};
  assert.equal((await launch({task,profile:p,registry:premium,store,live:true,runner})).status,'blocked');
  const x=await launch({task:{...task,escalationReason:'security review of auth flow'},profile:p,registry:premium,store,live:true,runner});
  assert.equal(x.status,'dispatched');
  assert.equal(store.snapshot().records.find(r=>r.id===x.id).escalationReason,'security review of auth flow');
  store.settle(x.id,10);assert.equal(store.rollover().historyCount,0);
});
test('Orca CLI resolves ORCA_CLI_COMMAND before bare orca',()=>{assert.equal(orcaCommand({ORCA_CLI_COMMAND:'/opt/orca/bin/orca'}),'/opt/orca/bin/orca');assert.equal(orcaCommand({ORCA_CLI_COMMAND:'  '}),'orca');assert.equal(orcaCommand({}),'orca');});
test('Orca 1.4.280 receipt shape: effective launch under worker.startOptions',async t=>{
  const store=fixture(t),eff={agent:'codex',model:'verified',effort:'low'};
  const runner=async args=>args[0]==='status'?{}:{ok:true,result:{worker:{dispatchId:'ctx_abc',startOptions:{launch:{effective:eff}}}}};
  const x=await launch({task,profile,registry,store,live:true,runner});
  assert.equal(x.status,'dispatched');assert.equal(x.dispatchId,'ctx_abc');
});
test('receipt without launch details is confirmed through worker-show',async t=>{
  const store=fixture(t),calls=[];
  const runner=async args=>{calls.push(args[1]);if(args[0]==='status')return {};if(args[1]==='worker-start')return {result:{dispatch:{id:'ctx_def'}}};return {result:{worker:{startOptions:{launch:{effective:{model:'verified',effort:'low'}}}}}};};
  assert.equal((await launch({task,profile,registry,store,live:true,runner})).status,'dispatched');
  assert.ok(calls.includes('worker-show'));
});
test('unknown launch is reconciled only when Orca shows the expected model',async t=>{
  const store=fixture(t);
  const bad=await launch({task,profile,registry,store,live:true,runner:async args=>args[0]==='status'?{}:args[1]==='worker-start'?{dispatchId:'ctx_1'}:{result:{worker:{startOptions:{launch:{effective:{model:'other',effort:'low'}}}}}}});
  assert.equal(bad.status,'unknown');
  const wrong=await reconcileLaunch({store,registry,id:bad.id,runner:async()=>({result:{worker:{startOptions:{launch:{effective:{model:'other',effort:'low'}}}}}})});
  assert.equal(wrong.status,'unknown');assert.equal(store.snapshot().records[0].status,'unknown');
  const ok=await reconcileLaunch({store,registry,id:bad.id,runner:async()=>({result:{worker:{startOptions:{launch:{effective:{model:'verified',effort:'low'}}}}}})});
  assert.equal(ok.status,'dispatched');assert.equal(store.snapshot().records[0].status,'dispatched');
  await assert.rejects(reconcileLaunch({store,registry,id:bad.id,runner:async()=>({})}),/unknown launch/);
  store.settle(bad.id,0,undefined);
});
