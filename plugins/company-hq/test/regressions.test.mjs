import test from 'node:test';
import assert from 'node:assert/strict';
import {route} from '../src/brain.mjs';
import {learningMeta,validateOutcome} from '../src/learning.mjs';

const model=id=>({id,agent:id==='a'?'codex':'claude',modelId:id,effort:'low',available:true,quota:9,costMicros:10,capabilities:['coding'],strength:1,contextTokens:1000});
const registry=[model('a'),model('b')];
const profile={allowedFunctions:['coding'],functions:{coding:['a','b']},workloads:{coding:{routine:[['a','b']]}},minConfidence:.85,learning:{enabled:true}};
const task={id:'task_x',function:'coding',workload:'routine',minStrength:1,contextTokens:10};
const record=(m,i,extra={})=>({id:m.id+i,taskId:'task_'+m.id+i,kind:'worker',status:'settled',actualMicros:10,learning:learningMeta(task,profile,m,'x'),outcome:{success:true,durationMs:10,evidenceRef:'e',...extra}});
const pick=(records,p=profile,t=task)=>route(t,p,registry,{micros:1000,calls:9},null,{records});
const row=(result,id)=>result.ranking.find(r=>r.id===id);

test('a regression lowers that pair’s score, even on high-risk tasks',()=>{
  const clean=[record(registry[0],1),record(registry[1],1)];
  const broke=[record(registry[0],1,{regressionsIntroduced:1}),record(registry[1],1)];
  assert.equal(pick(clean).model.id,'a');
  const result=pick(broke);
  assert.equal(result.model.id,'b');
  assert.ok(row(result,'a').score<row(pick(clean),'a').score);
  assert.equal(row(result,'b').score,row(pick(clean),'b').score);
  const high={...task,risk:'high'};
  const records=broke.map(r=>({...r,learning:learningMeta(high,profile,registry.find(m=>r.id.startsWith(m.id)),'x')}));
  assert.equal(pick(records,profile,high).model.id,'b');
  const more=pick([record(registry[0],1,{regressionsIntroduced:5}),record(registry[1],1)]);
  assert.ok(row(more,'a').score<row(result,'a').score);
});

test('older records without the field score as zero regressions; the weight is configurable',()=>{
  const old=[record(registry[0],1)],zero=[record(registry[0],1,{regressionsIntroduced:0})];
  assert.deepEqual(pick(old).ranking,pick(zero).ranking);
  const off={...profile,learning:{...profile.learning,regressionWeight:0}};
  assert.equal(row(pick([record(registry[0],1,{regressionsIntroduced:3})],off),'a').score,row(pick(old,off),'a').score);
});

test('outcome measurements are validated and default regressions to zero',()=>{
  const base={success:true,durationMs:1,evidenceRef:'e'};
  assert.equal(validateOutcome(base).regressionsIntroduced,0);
  assert.equal(validateOutcome({...base,humanInterventionCount:2}).humanIntervention,true);
  assert.equal(validateOutcome({...base,humanInterventionCount:0}).humanIntervention,false);
  const full={...base,tokens:{input:1,output:2,total:3},reportedCostMicros:5,costPerSuccessMicros:null,costPerSuccessBasis:'estimate'};
  assert.deepEqual(validateOutcome(full),{...full,regressionsIntroduced:0});
  for(const bad of [{regressionsIntroduced:-1},{regressionsIntroduced:1.5},{regressionsIntroduced:'1'},{humanInterventionCount:-1},{humanInterventionCount:1,humanIntervention:false},{tokens:{input:1}},{costPerSuccessBasis:'guess'}])
    assert.throws(()=>validateOutcome({...base,...bad}),/Invalid/);
});
