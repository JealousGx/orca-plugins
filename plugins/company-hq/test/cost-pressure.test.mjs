import test from 'node:test';
import assert from 'node:assert/strict';
import {route} from '../src/brain.mjs';

// Busywork: Luna Low costs about $0.005 a task, so a tight Codex plan should barely count against it.
const profile={allowedFunctions:['communication'],functions:{communication:['luna-low','haiku-low']},
  workloads:{communication:{routine:[['luna-low'],['haiku-low']]}},defaultWorkloads:{communication:'routine'},minConfidence:.85,learning:{enabled:true}};
const reg=[{id:'luna-low',agent:'codex',modelId:'gpt-6-luna',effort:'low',available:true,quota:9,costMicros:5000,capabilities:['communication'],strength:1,contextTokens:8000},
  {id:'haiku-low',agent:'claude',modelId:'claude-haiku-5-5',effort:'low',available:true,quota:9,costMicros:44000,capabilities:['communication'],strength:1,contextTokens:8000}];
const task={function:'communication',workload:'routine',minStrength:1,contextTokens:500},budget={micros:1e9,calls:9};

test('a cheap model is barely penalised by its plan usage',()=>{
  assert.equal(route(task,{...profile,providerCapacity:{codex:.23,claude:.88}},reg,budget).model.id,'luna-low');
});
test('at equal cost, plan headroom still decides',()=>{
  const same=reg.map(m=>({...m,costMicros:44000}));
  assert.equal(route(task,{...profile,providerCapacity:{codex:.23,claude:.88}},same,budget).model.id,'haiku-low');
});
