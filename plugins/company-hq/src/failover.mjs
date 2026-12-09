import {route,isHostVerified} from './brain.mjs';
import {recordExhausted} from './quota.mjs';

export async function failover({failure,profile,registry,budget,store,now=Date.now()}){
  if(!failure||failure.failureKind!=='usageLimitReached'||typeof failure.agent!=='string'||
    !/^task_[A-Za-z0-9_-]+$/.test(failure.taskId??'')||typeof failure.dispatchId!=='string'||
    !/^[A-Za-z0-9_-]{1,128}$/.test(failure.dispatchId)||!Number.isFinite(Date.parse(failure.resetsAt))||Date.parse(failure.resetsAt)<=now)
    throw Error('Invalid usageLimitReached failure payload');
  const until=Date.parse(failure.resetsAt);
  await recordExhausted(store,failure.agent,{until,source:'usageLimitReached dispatch '+failure.dispatchId},now);
  const task={id:failure.taskId,function:failure.function??'coding',workload:failure.workload,minStrength:failure.minStrength??1,contextTokens:failure.contextTokens??0};
  const capacity={...profile.providerCapacity,[failure.agent]:0};
  const selected=route(task,{...profile,providerCapacity:capacity,providerResets:{...profile.providerResets,[failure.agent]:until}},profile.pin?registry.filter(isHostVerified):registry,budget,null,store.snapshot());
  if(selected.status!=='selected')throw Error('No failover model: '+(selected.reason??selected.status));
  const model=selected.model;
  store.update(s=>{(s.records??=[]).push({id:'provider-limit-'+failure.dispatchId,taskId:failure.taskId,dispatchId:failure.dispatchId,modelId:failure.model??'__unknown__',provider:failure.agent,kind:'provider_limit',reason:'provider_limit',status:'settled',outcome:{success:false,reason:'provider_limit'},at:new Date(now).toISOString(),resetsAt:failure.resetsAt});return true;});
  return {status:'selected',provider:model.agent,model:model.modelId??model.id,modelId:model.id,resetsAt:failure.resetsAt,command:`orca orchestration worker-start --task ${failure.taskId} --retry-of ${failure.dispatchId} --agent ${model.agent} --model ${model.modelId??model.id}${profile.pin&&model.effort?' --effort '+model.effort:''}`};
}
