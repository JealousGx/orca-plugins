import {test} from 'node:test';
import assert from 'node:assert/strict';
import {route} from '../src/brain.mjs';
import {estimateQuotaFraction,learningMeta,modelIdentity} from '../src/learning.mjs';

const task={id:'task_new',function:'coding',minStrength:1,contextTokens:100,scope:'small'};
const profile={allowedFunctions:['coding'],functions:{coding:['a','b']},
  defaultWorkloads:{coding:'routine'},workloads:{coding:{routine:[['a','b']]}},
  providerCapacity:{codex:.4,claude:.3},capacityReserve:.1};
const a={id:'a',agent:'codex',modelId:'model-a',effort:'low',available:true,quota:10,costMicros:5,capabilities:['coding'],strength:1,contextTokens:1000};
const b={...a,id:'b',agent:'claude',modelId:'model-b'};
const budget={micros:100,calls:10};

function observation(quotaFraction,model=a,observedTask=task){
  return {taskId:'task_previous',kind:'worker',status:'settled',actualMicros:0,
    learning:learningMeta(observedTask,profile,model,'test'),
    outcome:{success:true,durationMs:1000,evidenceRef:'coordinator test',quotaFraction}};
}

test('drain estimate needs three verified fractions from the same model identity, function and workload',()=>{
  const history=[observation(.9)];
  const two=[observation(.2),observation(undefined),observation(.01,b),
    observation(.01,{...a,effort:'high'}),observation(.01,a,{...task,function:'research'}),
    observation(.01,a,{...task,workload:'routine-extra'}),
    {...observation(.01),outcome:undefined,report:{outcome:'succeeded'}}];
  const estimate=records=>estimateQuotaFraction(task,profile,modelIdentity(a),{history,records});
  assert.equal(estimate(two),null);
  const sibling=observation(.4,a,{...task,workload:'routine',scope:'large'});
  assert.equal(estimate([...two,sibling]),.4);
  assert.equal(estimate([...two,sibling,observation(0)]),(.2+.4)/2);
});

test('route skips estimated drain that reaches the reserve and keeps an eligible peer',()=>{
  const state={records:[
    ...[.2,.3,.8].map(fraction=>observation(fraction)),
    ...[.05,.1,.12].map(fraction=>observation(fraction,b)),
  ]};
  for(const learning of [{enabled:false},{enabled:true}]){
    const configured={...profile,learning};
    const selected=route(task,configured,[a,b],budget,null,state);
    assert.equal(selected.model.id,'b');
    assert.deepEqual(selected.drainSkipped,[{
      modelId:'a',provider:'codex',headroom:.4,estimate:.3,reserve:.1,reason:'estimated drain reaches provider reserve',
    }]);
    const blocked=route(task,configured,[a],budget,null,state);
    assert.equal(blocked.status,'blocked');
    assert.deepEqual(blocked.drainSkipped,selected.drainSkipped);
  }
});

test('route uses the provider session reserve, provider number, default and zero in order',()=>{
  const state={records:[.2,.3,.8].map(fraction=>observation(fraction))};
  const reserves=[
    [{codex:{session:.2,weekly:.01},default:.01},.2],
    [{codex:.2,default:.01},.2],
    [{codex:{weekly:.01},default:.2},.2],
    [{codex:{weekly:.2}},0],
  ];
  for(const [capacityReserve,threshold] of reserves){
    const configured={...profile,capacityReserve,providerCapacity:{codex:.3,claude:.2}};
    const selected=route(task,configured,[a,b],budget,null,state);
    assert.equal(selected.model.id,'b');
    assert.equal(selected.drainSkipped[0].reserve,threshold);
  }
  const configured={...profile,capacityReserve:{codex:{session:.01,weekly:.2},default:.2}};
  assert.equal(route(task,configured,[a,b],budget,null,state).model.id,'a');
});

test('route is unchanged with insufficient samples or no capacity value for the model provider',()=>{
  const short={records:[observation(.8),observation(.9)]};
  const baseline=route(task,profile,[a,b],budget);
  assert.equal(baseline.model.id,'a');
  assert.deepEqual(route(task,profile,[a,b],budget,null,short),baseline);

  const noCodexCapacity={...profile,providerCapacity:{claude:.3}};
  const complete={records:[...short.records,observation(.7)]};
  const noCapacityResult=route(task,noCodexCapacity,[a,b],budget,null,complete);
  assert.equal(noCapacityResult.model.id,'a');
  assert.deepEqual(noCapacityResult,route(task,noCodexCapacity,[a,b],budget));
});

// An example reading: Claude weekly 89% used (11% left, paced to about 5%), session 26% used,
// and Opus Low complex runs measured at 2-9% of the five-hour session but about 1% of the week.
test('each window drain is compared with that same window, not with the paced weekly headroom',()=>{
  const week=Date.parse('2026-12-10T07:59:59Z'),session=Date.parse('2026-12-08T12:59:59Z');
  const reading=(s,w)=>({session:{usedPercent:s,resetsAt:session},weekly:{usedPercent:w,resetsAt:week}});
  const run=(fraction,before,after)=>({...observation(fraction,b),usageAtLaunch:before,usageAtSettle:after});
  const state={records:[
    run(.09,reading(1,80),reading(10,81)),run(.09,reading(10,81),reading(19,82)),
    run(.02,reading(19,82),reading(21,82)),run(.02,reading(21,82),reading(23,83)),
    run(.07,reading(3,86),reading(10,87)),
  ]};
  const claudeOnly={...profile,functions:{coding:['b']},workloads:{coding:{routine:[['b']]}},capacityReserve:{claude:0,default:.1}};
  // Old reading: paced weekly headroom 0.05 against a 7% session drain refuses the run.
  const old=route(task,{...claudeOnly,providerCapacity:{claude:.05}},[b],budget,null,state);
  assert.equal(old.status,'blocked');
  // Per window: 7% of a session with 74% left, 1% of a week with 11% left. It runs.
  const live={...claudeOnly,providerCapacity:{claude:.05},providerWindows:{claude:{session:.74,weekly:.11}}};
  assert.equal(route(task,live,[b],budget,null,state).model.id,'b');
  assert.equal(estimateQuotaFraction(task,profile,modelIdentity(b),state,'weekly'),.01);
  // A window that really cannot hold one more run still refuses, and says which window.
  const tight=route(task,{...live,providerWindows:{claude:{session:.05,weekly:.11}}},[b],budget,null,state);
  assert.equal(tight.status,'blocked');
  assert.deepEqual(tight.drainSkipped,[{modelId:'b',provider:'claude',window:'session',headroom:.05,estimate:.07,reserve:0,reason:'estimated drain reaches provider reserve'}]);
  const weekReserve=route(task,{...live,capacityReserve:{claude:{weekly:.105}}},[b],budget,null,state);
  assert.equal(weekReserve.drainSkipped[0].window,'weekly');
});
