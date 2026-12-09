import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {learningMeta} from '../src/learning.mjs';
import {verifyOutcome} from '../src/runtime.mjs';
import {Store} from '../src/store.mjs';

const limits={micros:100,calls:5,taskCalls:3,messagesPerTask:2};
const profile={allowedFunctions:['research'],functions:{research:['model']},capacityWindows:['session'],learning:{enabled:true}};
const model={id:'model',agent:'codex',modelId:'host-model',hostVerified:true,available:true,quota:3,costMicros:20,capabilities:['research'],strength:1,contextTokens:1000};
const task={id:'task_1',function:'research',minStrength:1,contextTokens:100};
const resetsAt=Date.now()+3600000;
const session=(usedPercent,reset=resetsAt)=>({usedPercent,resetsAt:reset});

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'brain-drain-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {dir,store:new Store(join(dir,'ledger'),limits)};
}

function cliFixture(t){
  const {dir,store}=fixture(t);
  const config=join(dir,'config.json'),input=join(dir,'input.json'),fakeOrca=join(dir,'fake-orca');
  writeFileSync(config,JSON.stringify({statePath:store.path,limits,profile,registry:[model]}));
  writeFileSync(input,JSON.stringify(task));
  writeFileSync(fakeOrca,`#!${process.execPath}
const [command, action] = process.argv.slice(2);
const reply = value => console.log(JSON.stringify({result:value}));
if (command === 'account' && action === 'list') {
  if (!process.env.BRAIN_TEST_RATE_LIMITS) process.exit(1);
  reply({rateLimits:JSON.parse(process.env.BRAIN_TEST_RATE_LIMITS)});
} else if (command === 'status') {
  reply({});
} else if (command === 'orchestration' && action === 'worker-start') {
  reply({dispatchId:'ctx_1',launch:{effective:{model:'host-model'}}});
} else if (command === 'orchestration' && action === 'worker-show') {
  reply({dispatch:{id:'ctx_1',taskId:'task_1',runId:'run_1',status:'completed'},worker:{agentTerminalHandle:'agent_1'}});
} else if (command === 'orchestration' && action === 'task-list') {
  const result = JSON.stringify({provenance:'worker_report',outcome:'succeeded',reportedBy:'agent_1',messageId:'msg_1'});
  reply({tasks:[{id:'task_1',status:'completed',result}]});
} else {
  throw Error('Unexpected fake Orca command: ' + process.argv.slice(2).join(' '));
}
`,{mode:0o700});
  const run=(command,rateLimits,...args)=>{
    const result=spawnSync(process.execPath,['src/cli.mjs',command,config,...args],{
      encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:fakeOrca,BRAIN_TEST_RATE_LIMITS:rateLimits?JSON.stringify(rateLimits):''},
    });
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  return {store,input,run};
}

test('CLI stores the chosen provider’s raw windows at launch and once at settlement',t=>{
  const {store,input,run}=cliFixture(t);
  const atLaunch={session:session(20),monthly:session(33,resetsAt+3000000000)};
  const launchLimits={codex:{status:'ok',...atLaunch,session:{...atLaunch.session,windowMinutes:300}},claude:{status:'ok',session:session(99)}};
  const route=run('route',launchLimits,input);
  assert.equal(route.model.id,model.id);
  assert.equal(route.capacity.codex,.8);
  assert.equal(store.snapshot().records.length,0);

  const launched=run('launch',launchLimits,input,'--live');
  assert.equal(launched.status,'dispatched');
  assert.deepEqual(store.snapshot().records[0].usageAtLaunch,atLaunch);

  const atSettle={session:session(35,resetsAt+60000),weekly:session(9,resetsAt+400000000)};
  assert.equal(run('collect',{codex:{status:'ok',...atSettle}}).settled.length,1);
  assert.equal(run('collect',{codex:{status:'ok',session:session(90)}}).settled.length,1);
  const record=store.snapshot().records[0];
  assert.deepEqual(record.usageAtSettle,atSettle);
  assert.equal(record.outcome,undefined);

  writeFileSync(input,JSON.stringify({id:launched.id,success:true,durationMs:1000,evidenceRef:'coordinator test'}));
  assert.equal(run('verify',undefined,input,'--confirmed').outcome.quotaFraction,.15);
});

test('CLI collection settles the worker when the provider usage read fails',t=>{
  const {store,input,run}=cliFixture(t);
  assert.equal(run('launch',{codex:{status:'ok',session:session(20)}},input,'--live').status,'dispatched');
  assert.equal(run('collect').settled.length,1);
  assert.equal(Object.hasOwn(store.snapshot().records[0],'usageAtSettle'),false);
});

test('verification derives drain only with two readings in the same session window',async t=>{
  const before={session:session(20)};
  const cases=[
    {name:'usage decreases',launch:before,settle:{session:session(10)},expected:0},
    {name:'session resets',launch:before,settle:{session:session(35,resetsAt+60001)}},
    {name:'launch reading is missing',settle:{session:session(35)}},
    {name:'settle reading is missing',launch:before},
    {name:'only weekly usage is present',launch:{weekly:session(20)},settle:{weekly:session(35)}},
    {name:'reset time is unknown',launch:before,settle:{session:{usedPercent:35}}},
    {name:'coordinator provides a zero fraction',launch:before,settle:{session:session(35)},explicit:0,expected:0},
  ];
  for(const {name,launch,settle,explicit,expected} of cases){
    await t.test(name,async subtest=>{
      const {store}=fixture(subtest);
      const id='reservation';
      store.reserve({id,taskId:task.id,modelId:model.id,micros:0,quota:model.quota,provider:model.agent,
        learning:learningMeta(task,profile,model,'test'),usageAtLaunch:launch});
      store.mark(id,'dispatched','ctx_1');
      store.settleReported(id,'ctx_1',{outcome:'succeeded'},settle);
      const input={id,success:true,durationMs:1000,evidenceRef:'coordinator test',quotaFraction:explicit};
      const runner=()=>assert.fail('Verification already has a duration');
      const {outcome}=await verifyOutcome({store,input,runner});
      if(expected===undefined)assert.equal(Object.hasOwn(outcome,'quotaFraction'),false);
      else assert.equal(outcome.quotaFraction,expected);
    });
  }
});
