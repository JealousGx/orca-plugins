import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {validateOutcome} from '../src/learning.mjs';
import {route} from '../src/brain.mjs';

const limits={micros:10,calls:2,taskCalls:2,messagesPerTask:2};
const outcome={success:true,durationMs:0,evidenceRef:'e'};
test('configuration validation table',()=>{
  for(const [path,config,error] of [['x',limits,null],['',limits,'Invalid ledger configuration'],['x',{...limits,calls:-1},'Invalid ledger configuration'],['x',{...limits,employeeCalls:1.5},'Invalid ledger configuration'],['x',{...limits,providerCalls:{codex:0}},null],['x',{...limits,providerCalls:{bad:0}},'Invalid provider allocation'],['x',{...limits,providerCalls:[]},'Invalid provider allocation'],['x',{...limits,employeeCallsById:{alice:0}},null],['x',{...limits,employeeCallsById:{constructor:0}},'Invalid employee allocation']]) {
    if(error) assert.throws(()=>new Store(path,config),{message:error}); else assert.doesNotThrow(()=>new Store(path,config));
  }
});
test('outcome validation table',()=>{
  for(const [value,valid] of [[outcome,true],[{...outcome,quotaFraction:1,humanIntervention:false},true],[null,false],[{...outcome,success:1},false],[{...outcome,durationMs:-1},false],[{...outcome,evidenceRef:' '},false],[{...outcome,humanIntervention:null},false],[{...outcome,quotaFraction:1.1},false]]) {
    if(valid) assert.doesNotThrow(()=>validateOutcome(value)); else assert.throws(()=>validateOutcome(value),{message:'Invalid verified outcome'});
  }
});
test('provider capacity validation table',()=>{
  for(const [capacity,valid] of [[undefined,true],[{},true],[{codex:0,claude:1},true],[null,false],[[],false],[{other:0},false],[{codex:NaN},false],[{codex:1.1},false]]) {
    const run=()=>route({function:'f'},{allowedFunctions:['f'],functions:{f:[]},providerCapacity:capacity},[],{micros:1,calls:1});
    if(valid) assert.doesNotThrow(run); else assert.throws(run,{message:'Invalid provider capacity'});
  }
});
test('reservation and settlement input validation table',()=>{
  const store=new Store('unused',limits); store.update=fn=>fn({records:[],spent:0,calls:0});
  const reservation={id:'a',taskId:'t',modelId:'m',micros:0,quota:1};
  for(const [value,valid] of [[reservation,true],[{...reservation,id:''},false],[{...reservation,micros:-1},false],[{...reservation,quota:0},false]]) {
    if(valid) assert.doesNotThrow(()=>store.reserve(value)); else assert.throws(()=>store.reserve(value),{message:'Invalid reservation'});
  }
  for(const value of [-1,1.5,NaN]) assert.throws(()=>store.settle('a',value),{message:'Invalid actual cost'});
  assert.throws(()=>store.settle('a',0),{message:'Invalid settlement'});
});

test('Jev candidate filtering table',async()=>{
  const {launch}=await import('../src/runtime.mjs');
  const base={agent:'codex',modelId:'verified',hostVerified:true,available:true,quota:2,costMicros:1,capabilities:['f'],strength:1,contextTokens:1};
  const task={id:'task_1',function:'f',minStrength:1,contextTokens:1,cloudDecisionAllowed:true,publicSummary:'public'};
  for(const [candidate,allow,expectedCalls] of [[{...base,id:'b'},true,1],[{...base,id:'b',available:false},true,0],[{...base,id:'b',hostVerified:false},true,0],[{...base,id:'b'},false,0]]) {
    const records=[]; let calls=0;
    const store={limits:{...limits,calls:10,taskCalls:5},snapshot:()=>({records,spent:0,calls:records.length}),reserve:r=>records.push(r),mark:()=>{}};
    const profile={allowedFunctions:['f'],functions:{f:allow?['a','b']:['a']}};
    const runner=async args=>args[0]==='status'?{}:{dispatchId:'d',launch:{effective:{model:'verified'}}};
    await launch({task,profile,registry:[{...base,id:'a'},candidate],store,live:true,runner,jev:{enabled:true,key:'x',costMicros:0,quota:2,fetcher:async()=>{calls++;return {ok:false};}}});
    assert.equal(calls,expectedCalls);
  }
});
