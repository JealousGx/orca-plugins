// Deterministic, bounded online ranking. No benchmark scores are treated as observations.
import {providersOf} from './providers.mjs';
const dimensions={scope:['tiny','small','medium','large'],reasoning:['simple','moderate','hard'],exploration:['none','narrow','broad'],risk:['low','medium','high']};
const taskWorkload=(task,profile)=>[task.function,task.workload??profile.defaultWorkloads?.[task.function]??'default'];
// Stored class keys start with the serialized function and workload, followed by a comma.
const workloadPrefix=(task,profile)=>JSON.stringify(taskWorkload(task,profile)).slice(0,-1)+',';
export function taskClass(task,profile){
  const values=Object.entries(dimensions).map(([key,allowed])=>{
    const value=task[key];
    if(value===undefined)return 'unspecified';
    if(!allowed.includes(value))throw Error('Invalid task dimension: '+key);
    return value;
  });
  return JSON.stringify([...taskWorkload(task,profile),...values]);
}
export function modelIdentity(m){
  return JSON.stringify([m.id,m.agent,m.modelId,m.effort??null,m.accountId??null]);
}
export function learningMeta(task,profile,model,reason){
  return {classKey:taskClass(task,profile),identity:modelIdentity(model),reason,...(reason==='controlled exploration'?{exploreEvery:profile.learning.exploreEvery??10}:{})};
}
const count=v=>Number.isSafeInteger(v)&&v>=0;
const optional=(v,ok)=>v===undefined||ok(v);
const tokenCounts=t=>Boolean(t)&&typeof t==='object'&&count(t.input)&&count(t.output)&&count(t.total)&&optional(t.cachedInput,count);
// Optional measurements. Absent means unmeasured, except regressionsIntroduced, which defaults to 0.
const measurements={
  humanInterventionCount:count,
  tokens:tokenCounts,
  reportedCostMicros:count,
  costPerSuccessMicros:v=>v===null||count(v),
  costPerSuccessBasis:v=>['estimate','provider-reported'].includes(v),
};
export function validateOutcome(outcome){
  if(!outcome||
    typeof outcome.success!=='boolean'||
    !Number.isSafeInteger(outcome.durationMs)||outcome.durationMs<0||
    typeof outcome.evidenceRef!=='string'||!outcome.evidenceRef.trim()||outcome.evidenceRef.length>1000||
    (outcome.humanIntervention!==undefined&&typeof outcome.humanIntervention!=='boolean')||
    (outcome.quotaFraction!==undefined&&(!Number.isFinite(outcome.quotaFraction)||outcome.quotaFraction<0||outcome.quotaFraction>1))||
    !optional(outcome.regressionsIntroduced,count)||
    Object.entries(measurements).some(([key,ok])=>!optional(outcome[key],ok)))throw Error('Invalid verified outcome');
  const interventions=outcome.humanInterventionCount;
  if(interventions!==undefined&&outcome.humanIntervention!==undefined&&outcome.humanIntervention!==interventions>0)throw Error('Invalid verified outcome');
  const humanIntervention=outcome.humanIntervention??(interventions===undefined?undefined:interventions>0);
  const out={success:outcome.success,durationMs:outcome.durationMs,evidenceRef:outcome.evidenceRef,regressionsIntroduced:outcome.regressionsIntroduced??0};
  if(humanIntervention!==undefined)out.humanIntervention=humanIntervention;
  if(outcome.quotaFraction!==undefined)out.quotaFraction=outcome.quotaFraction;
  for(const key of Object.keys(measurements))if(outcome[key]!==undefined)out[key]=outcome[key];
  return out;
}
export function observations(state={}){
  return [...(state.history??[]),...(state.records??[])].filter(r=>r.kind==='worker'&&r.status==='settled'&&r.learning&&r.outcome&&typeof r.outcome.success==='boolean'&&Number.isSafeInteger(r.actualMicros)&&r.actualMicros>=0);
}
// How much of one usage window a settled worker used, from the readings at launch and at settle.
// Other sessions share the allowance, so this is an approximate upper bound.
export function windowDrain(record,window='session'){
  const before=record.usageAtLaunch?.[window],after=record.usageAtSettle?.[window];
  const valid=w=>Number.isFinite(w?.resetsAt)&&Number.isFinite(w.usedPercent);
  if(!valid(before)||!valid(after)||Math.abs(after.resetsAt-before.resetsAt)>60000)return undefined;
  const fraction=Math.max(0,after.usedPercent-before.usedPercent)/100;
  return fraction<=1?fraction:undefined;
}
// Median drain of one usage window for this model, function and workload; null below three samples.
// The session figure is the verified quotaFraction (a coordinator may supply its own); longer
// windows are measured from the usage readings, because a session share is not a weekly share.
export function estimateQuotaFraction(task,profile,identity,state={},window='session'){
  const prefix=workloadPrefix(task,profile);
  const fractions=observations(state)
    .filter(({learning})=>learning.identity===identity&&typeof learning.classKey==='string'&&learning.classKey.startsWith(prefix))
    .map(r=>window==='session'?r.outcome.quotaFraction:windowDrain(r,window))
    .filter(fraction=>Number.isFinite(fraction)&&fraction>=0&&fraction<=1);
  if(fractions.length<3)return null;
  fractions.sort((a,b)=>a-b);
  const middle=Math.floor(fractions.length/2);
  return fractions.length%2===1?fractions[middle]:(fractions[middle-1]+fractions[middle])/2;
}
const unit=(x,scale)=>x/(x+scale);
const configNumber=(value,otherwise,min,max)=>Number.isFinite(value)&&value>=min&&value<=max?value:otherwise;
// Optional registry row field `prior`: {function: starting score strictly between 0 and 1}. Invalid entries are ignored here; validatePriors refuses them in the config.
const priorOf=(model,fn)=>{const v=model.prior?.[fn];return Number.isFinite(v)&&v>0&&v<1?v:undefined;};
export function validatePriors(registry,profile){
  const known=new Set([...(profile?.allowedFunctions??[]),...Object.keys(profile?.functions??{}),...Object.keys(profile?.workloads??{})]);
  for(const [i,m] of (Array.isArray(registry)?registry:[]).entries()){
    if(m?.prior===undefined)continue;
    const row=`registry row "${m.id??i}"`,p=m.prior;
    if(!p||typeof p!=='object'||Array.isArray(p))throw Error(`${row}: prior must be an object mapping function name to a number between 0 and 1`);
    for(const [fn,v] of Object.entries(p)){
      if(!known.has(fn))throw Error(`${row}: prior names unknown function "${fn}". Valid functions: ${[...known].join(', ')}`);
      if(!Number.isFinite(v)||v<=0||v>=1)throw Error(`${row}: prior for "${fn}" must be a number strictly between 0 and 1`);
    }
  }
}
export function rankModels(task,profile,eligible,state={},tiers=null){
  const cfg=profile.learning??{},classKey=taskClass(task,profile),verified=observations(state);
  const preferable=providersOf(eligible);
  const exactRows=verified.filter(r=>r.learning.classKey===classKey);
  const poolBelow=configNumber(Number.isInteger(cfg.poolBelow)?cfg.poolBelow:undefined,3,0,1000);
  const poolWeight=configNumber(cfg.poolWeight,.5,0,1);
  const prefix=workloadPrefix(task,profile);
  const siblingRows=poolBelow>0&&poolWeight>0?verified.filter(r=>{
    const key=r.learning.classKey;
    return typeof key==='string'&&key!==classKey&&key.startsWith(prefix);
  }):[];
  const priorN=configNumber(cfg.priorSamples,4,1,100),costScale=configNumber(cfg.costScaleMicros,100000,1,1e12),timeScale=configNumber(cfg.timeScaleMs,300000,1,1e12);
  const costWeight=configNumber(cfg.costWeight,.12,0,1),timeWeight=configNumber(cfg.timeWeight,.12,0,1),capacityWeight=configNumber(cfg.capacityWeight,.10,0,1),quotaWeight=configNumber(cfg.quotaWeight,.10,0,1),regressionWeight=configNumber(cfg.regressionWeight,.30,0,1);
  const priorSuccess=configNumber(cfg.priorSuccess,.70,0,1),priorOrder=configNumber(cfg.priorOrderWeight,.04,0,.2);
  const taskFailures=new Set([...(state.history??[]),...(state.records??[])].filter(r=>r.taskId===task.id&&r.kind==='worker'&&r.status==='settled'&&r.outcome?.success===false&&r.learning).map(r=>r.learning.identity));
  // Prior order comes from the workload tier (peers share one), else list position.
  const tierOf=(model,i)=>tiers?.get(model.id)??i;
  const maxTier=Math.max(1,...eligible.map(tierOf));
  const maxCost=Math.max(0,...eligible.map(m=>Number.isFinite(m.costMicros)?m.costMicros:0));
  const ranked=eligible.map((model,i)=>{
    const identity=modelIdentity(model);
    const exact=exactRows.filter(r=>r.learning.identity===identity);
    const pooled=exact.length<poolBelow?siblingRows.filter(r=>r.learning.identity===identity):[];
    const n=exact.length+pooled.length*poolWeight;
    const weightedSum=metric=>exact.reduce((sum,r)=>sum+metric(r),0)+poolWeight*pooled.reduce((sum,r)=>sum+metric(r),0);
    const wins=weightedSum(r=>Number(r.outcome.success));
    const tier=tierOf(model,i);
    const success=(wins+priorN*Math.max(0,(priorOf(model,task.function)??priorSuccess)-priorOrder*tier/maxTier))/(n+priorN);
    // Failures are included in cost/time; estimates are not substituted for observations.
    const cost=(weightedSum(r=>unit(r.actualMicros,costScale))+priorN*.5)/(n+priorN);
    const time=(weightedSum(r=>unit(r.outcome.durationMs,timeScale))+priorN*.5)/(n+priorN);
    const hasQuota=r=>Number.isFinite(r.outcome.quotaFraction);
    const quota=(weightedSum(r=>hasQuota(r)?r.outcome.quotaFraction:0)+priorN*.5)/(weightedSum(r=>Number(hasQuota(r)))+priorN);
    const capacity=profile.providerCapacity?.[model.agent]??1;
    // A cheap model barely drains the plan, so scale usage pressure by its cost relative to the priciest candidate.
    const costShare=maxCost>0&&Number.isFinite(model.costMicros)?Math.max(0.05,model.costMicros/maxCost):1;
    const pressure=(1-Math.max(0,Math.min(1,capacity)))*costShare;
    const intervention=weightedSum(r=>Number(r.outcome.humanIntervention===true))/(n+priorN);
    // Older records have no regression count and read as zero. This is a quality penalty, so risk never discounts it.
    const regressions=weightedSum(r=>unit(r.outcome.regressionsIntroduced??0,1))/(n+priorN);
    const riskFactor=task.risk==='high'?0.25:1;
    const score=success-riskFactor*(costWeight*cost+timeWeight*time+capacityWeight*pressure+quotaWeight*quota)-.08*intervention-regressionWeight*regressions;
    // Preserve local-first and explicit operator provider preference. The latter is a hard preference, not inferred from plan prices.
    const group=model.local===true?0:model.agent==='opencode'&&profile.providerPreference!=='opencode'?3:preferable.includes(profile.providerPreference)&&model.agent!==profile.providerPreference?2:1;
    return {model,identity,index:i,tier,n,wins,exactSamples:exact.length,pooledSamples:pooled.length,success,cost,time,quota,pressure,regressions,score,group,failed:taskFailures.has(identity)};
  }).sort((a,b)=>a.group-b.group||Number(a.failed)-Number(b.failed)||b.score-a.score||a.tier-b.tier||a.index-b.index);
  const fresh=ranked.filter(r=>!r.failed);
  const choices=fresh.length?fresh:ranked;
  const pool=choices.filter(r=>r.group===choices[0].group);
  // First attempts only; no extra dispatches. Count historical attempts, not merely settled successes.
  const attempts=[...(state.history??[]),...(state.records??[])].filter(r=>r.kind==='worker'&&r.learning?.classKey===classKey).length;
  const every=configNumber(cfg.exploreEvery,10,0,10000);
  const priorTask=[...(state.history??[]),...(state.records??[])].some(r=>r.kind==='worker'&&r.taskId===task.id);
  const explore=cfg.explorationEnabled===true&&task.allowExploration===true&&task.risk==='low'&&Number.isInteger(every)&&every>=2&&!priorTask&&pool.length>1&&(attempts+1)%every===0;
  const picked=explore?[...pool].sort((a,b)=>a.n-b.n||a.index-b.index)[0]:pool[0];
  const learned=exactRows.length>0||ranked.some(r=>r.pooledSamples>0);
  return {model:picked.model,reason:explore?'controlled exploration':learned?'learned performance':priorOf(picked.model,task.function)!==undefined?'starting score':'cold-start preference',ranking:ranked.map(({model,identity,index,tier,group,failed,...stats})=>({id:model.id,failedOnTask:failed,...stats}))};
}
