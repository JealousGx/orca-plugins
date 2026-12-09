import assert from 'node:assert/strict';
import test from 'node:test';
import {route} from '../src/brain.mjs';
import {learningMeta} from '../src/learning.mjs';

const task = {id:'target', function:'coding', workload:'routine', minStrength:1, contextTokens:100, scope:'small', risk:'low'};
const sibling = {...task, scope:'large'};
const a = {id:'a', agent:'codex', modelId:'model-a', available:true, quota:100, strength:3, contextTokens:1000, costMicros:5, capabilities:['coding']};
const b = {...a, id:'b', modelId:'model-b'};
const profile = {allowedFunctions:['coding'], functions:{coding:['a','b']}, workloads:{coding:{routine:[['a','b']]}}, learning:{enabled:true}};
const budget = {micros:100, calls:20};

function record(model, observedTask, success = true) {
  return {
    taskId:'previous', kind:'worker', status:'settled', actualMicros:100000,
    learning:learningMeta(observedTask,profile,model,'test'),
    outcome:{success, durationMs:300000, evidenceRef:'coordinator test report'},
  };
}

function pick(records = [], learning = {}, target = task, history = []) {
  return route(target,{...profile,learning:{...profile.learning,...learning}},[a,b],budget,null,{records,history});
}

const row = (result,id) => result.ranking.find(candidate=>candidate.id===id);
const near = (actual,expected) => assert.ok(Math.abs(actual-expected)<1e-12, `Expected ${actual} to be close to ${expected}`);

test('verified sibling success puts an otherwise equal peer first',()=>{
  assert.equal(pick().model.id,'a');
  const result = pick([],{},task,[record(b,sibling)]);
  assert.equal(result.model.id,'b');
  assert.equal(result.reason,'learned performance');
  const {exactSamples,pooledSamples,n,wins} = row(result,'b');
  assert.deepEqual({exactSamples,pooledSamples,n,wins},{exactSamples:0,pooledSamples:1,n:.5,wins:.5});
});

test('exact observations outweigh individual pooled observations and meet the threshold per model',()=>{
  const exact = record(a,task);
  const pooled = record(b,sibling);
  const sparse = pick([exact,pooled]);
  assert.equal(sparse.model.id,'a');
  assert.ok(row(sparse,'a').success>row(sparse,'b').success);
  const result = pick([exact,exact,exact,record(a,sibling,false),pooled]);
  assert.equal(row(result,'a').exactSamples,3);
  assert.equal(row(result,'a').pooledSamples,0);
  assert.equal(row(result,'b').pooledSamples,1);
});

test('pooling requires both the same function and workload and a verified outcome',()=>{
  const report = {...record(b,sibling),outcome:undefined,report:{outcome:'succeeded'}};
  const records = [record(b,{...sibling,function:'research'}),record(b,{...sibling,workload:'routine-extra'}),report];
  assert.deepEqual(pick(records),pick());
});

test('poolBelow zero restores the exact-class ranking and reason',()=>{
  const cfg = {poolBelow:0};
  const pooled = record(b,sibling);
  assert.deepEqual(pick([pooled],cfg),pick());
  const exact = record(a,task,false);
  assert.deepEqual(pick([exact,pooled],cfg),pick([exact]));
});

test('pool weight applies to every smoothed statistic, including optional quota',()=>{
  const exact = {...record(b,task,false),actualMicros:0};
  exact.outcome.quotaFraction = .2;
  const first = record(b,sibling);
  Object.assign(first.outcome,{durationMs:0,quotaFraction:.8,humanIntervention:true});
  const second = {...record(b,sibling,false),actualMicros:300000};
  second.outcome.durationMs = 900000;
  const stats = row(pick([exact,first,second]),'b');

  assert.equal(stats.n,2);
  assert.equal(stats.wins,.5);
  near(stats.success,(.5+2.8)/6);
  near(stats.cost,(.25+.375+2)/6);
  near(stats.time,(.5+.375+2)/6);
  near(stats.quota,(.2+.4+2)/5.5);
  near(stats.score,stats.success-.12*stats.cost-.12*stats.time-.10*stats.quota-.08*.5/6);
});

test('pool settings use validated values and fall back to defaults',()=>{
  const records = [record(b,task,false),record(b,sibling)];
  assert.equal(row(pick(records,{poolBelow:1}),'b').pooledSamples,0);
  assert.equal(row(pick(records,{poolBelow:1000,poolWeight:1}),'b').n,2);
  assert.equal(row(pick(records,{poolWeight:.25}),'b').n,1.25);
  assert.deepEqual(pick(records,{poolWeight:0}),pick(records.slice(0,1)));
  for (const poolBelow of [-1,1.5,1001,'0']) {
    assert.deepEqual(pick(records,{poolBelow}),pick(records));
  }
  for (const poolWeight of [-.1,1.1,Infinity,'0']) {
    assert.deepEqual(pick(records,{poolWeight}),pick(records));
  }
});

test('only exact attempts advance exploration slots and pooled counts rank eligible peers',()=>{
  const enabled = {explorationEnabled:true,exploreEvery:2};
  const target = {...task,allowExploration:true};
  const pooled = record(a,sibling);
  assert.equal(pick([pooled],enabled,target).reason,'learned performance');
  const exactAttempt = {...record(a,task),status:'dispatched',outcome:undefined};
  const result = pick([pooled,exactAttempt],enabled,target);
  assert.equal(result.reason,'controlled exploration');
  assert.equal(result.model.id,'b');
});
