import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';

const limits={micros:1000,calls:20,taskCalls:3,messagesPerTask:2};
const learning={classKey:'["coding","routine"]',identity:'["cheap"]',reason:'cold-start preference'};
// A ledger with one settled coding pick on dispatch ctx_1, and a fake Orca that times that dispatch at 10 minutes.
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'brain-verify-cli-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new Store(join(dir,'ledger'),limits),config=join(dir,'config.json'),fakeOrca=join(dir,'fake-orca');
  store.reserve({id:'p1',taskId:'pick_p1',modelId:'cheap',micros:20,quota:20,provider:'claude',source:'pick',pickFunction:'coding',pickOwner:'boss',learning});
  store.attach('p1',{taskId:'task_1',dispatchId:'ctx_1'});
  store.settleReported('p1','ctx_1',{outcome:'succeeded',messageId:'m',reportedBy:'a',subject:'done',body:''});
  writeFileSync(config,JSON.stringify({statePath:store.path,limits,profile:{},registry:[]}));
  writeFileSync(fakeOrca,`#!${process.execPath}
const [command,action]=process.argv.slice(2);
if(command==='orchestration'&&action==='worker-show')console.log(JSON.stringify({result:{dispatch:{id:'ctx_1',dispatchedAt:'2026-12-04 12:00:00',completedAt:'2026-12-04T12:10:00.000Z'}}}));
else process.exit(1);
`,{mode:0o700});
  const run=(...args)=>spawnSync(process.execPath,['src/cli.mjs','verify',config,...args],{encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:fakeOrca}});
  return {store,run,dir};
}

test('verify takes a dispatch ID, a pass or fail verdict and a note on one line',t=>{
  const {store,run}=fixture(t);
  const x=run('ctx_1','pass','PR','#9','merged;','npm','test','40/40');
  assert.equal(x.status,0,x.stderr);
  const r=store.snapshot().records[0];
  assert.equal(r.outcome.success,true);assert.equal(r.outcome.evidenceRef,'PR #9 merged; npm test 40/40');
  assert.equal(r.outcome.durationMs,600000);
});

test('a one-line fail without a note still records the coordinator verdict',t=>{
  const {store,run}=fixture(t);
  assert.equal(run('ctx_1','fail').status,0);
  const r=store.snapshot().records[0];
  assert.equal(r.outcome.success,false);assert.match(r.outcome.evidenceRef,/coordinator verdict: fail/);
});

test('the reservation ID works too, and an unknown ID or bad verdict is refused',t=>{
  const {store,run}=fixture(t);
  assert.notEqual(run('ctx_9','pass').status,0);
  assert.notEqual(run('ctx_1','maybe').status,0);
  assert.equal(store.snapshot().records[0].outcome,undefined);
  assert.equal(run('p1','pass','checked').status,0);
  assert.equal(store.snapshot().records[0].outcome.success,true);
});

test('the JSON-file form keeps working and still needs --confirmed',t=>{
  const {store,run,dir}=fixture(t),input=join(dir,'v.json');
  writeFileSync(input,JSON.stringify({id:'p1',success:true,evidenceRef:'coordinator test'}));
  assert.notEqual(run(input).status,0);
  const x=run(input,'--confirmed');
  assert.equal(x.status,0,x.stderr);
  assert.equal(store.snapshot().records[0].outcome.evidenceRef,'coordinator test');
});
