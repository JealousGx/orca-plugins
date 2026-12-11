import test from 'node:test';
import assert from 'node:assert/strict';
import {route} from '../src/brain.mjs';
import {learningMeta,validatePriors} from '../src/learning.mjs';
const task={id:'task_target',function:'coding',workload:'routine',minStrength:1,contextTokens:100,scope:'small',reasoning:'simple',exploration:'none',risk:'low'};
const profile={employeeId:'e',allowedFunctions:['coding','planning'],functions:{coding:['a','b']},workloads:{coding:{routine:['a','b']}},learning:{enabled:true}};
const a={id:'a',agent:'codex',modelId:'model-a',effort:'high',hostVerified:true,available:true,quota:100,strength:3,contextTokens:1000,costMicros:5,capabilities:['coding']};
const b={...a,id:'b',agent:'claude',modelId:'model-b'};
const budget={micros:100,calls:20};
const pick=(models,records=[])=>route(task,profile,models,budget,null,{records});
const rec=(m,i,success)=>({id:'r'+i,taskId:'task_'+i,kind:'worker',status:'settled',actualMicros:5,learning:learningMeta(task,profile,m,'test'),outcome:{success,durationMs:1000,evidenceRef:'test report'}});
test('a prior changes the order when there are no results, and says so',()=>{
  assert.equal(pick([a,b]).model.id,'a');
  const r=pick([a,{...b,prior:{coding:.85}}]);
  assert.equal(r.model.id,'b');assert.equal(r.reason,'starting score');
});
test('a prior for another function changes nothing',()=>{
  const r=pick([a,{...b,prior:{planning:.9}}]);
  assert.equal(r.model.id,'a');assert.equal(r.reason,'cold-start preference');
});
test('no prior is byte-for-byte unchanged, and a prior on the other model keeps its reason honest',()=>{
  assert.deepEqual(pick([a,b]),pick([a,{...b,prior:undefined}]));
  const r=pick([{...a,prior:{coding:.9}},b]);
  assert.equal(r.model.id,'a');assert.equal(r.reason,'starting score');
});
test('verified failures override a high prior',()=>{
  const high={...b,prior:{coding:.95}};
  assert.equal(pick([a,high]).model.id,'b');
  const records=Array.from({length:6},(_,i)=>rec(high,i,false));
  const r=pick([a,high],records);
  assert.equal(r.model.id,'a');assert.equal(r.reason,'learned performance');
});
test('invalid priors name the registry row',()=>{
  const ok=[{id:'a',prior:{coding:.78,planning:.85}},{id:'b'}];
  assert.doesNotThrow(()=>validatePriors(ok,profile));
  for(const [prior,message] of [['x',/registry row "a".*object/],[[.5],/registry row "a".*object/],[null,/registry row "a".*object/],[{nope:.5},/registry row "a".*unknown function "nope"/],[{coding:0},/registry row "a".*strictly between/],[{coding:1},/registry row "a".*strictly between/],[{coding:'.5'},/registry row "a".*strictly between/],[{coding:NaN},/registry row "a".*strictly between/]])
    assert.throws(()=>validatePriors([{id:'a',prior}],profile),message);
});
test('a prior that slipped past validation is ignored at routing time',()=>{
  assert.deepEqual(pick([a,{...b,prior:{coding:5}}]),pick([a,b]));
});
