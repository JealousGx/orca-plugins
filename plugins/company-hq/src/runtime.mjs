import {validEmployeeId,employeeCap,whenUnlocked} from './store.mjs';
import {route,dispatchArgs,placementArgs,runArg,admitMessage,candidateIds,isHostVerified,launchFlags} from './brain.mjs';
import {learningMeta,modelIdentity,windowDrain} from './learning.mjs';
import {decide} from './jev.mjs';
import {noteQuotaError} from './quota.mjs';
import {cashLeft} from './cash.mjs';
import {repositoryAt,branchAt} from './repo-lock.mjs';
import {linkHandoff} from './handoffs.mjs';
import {checkCorpAdmission,consumeCorpAdmission,denyManagedAlternative} from './corp-admission.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
const exec=promisify(execFile);
// Orca terminals export ORCA_CLI_COMMAND; a bare `orca` may be missing or a different install elsewhere.
export function orcaCommand(env=process.env) {
  const c=env.ORCA_CLI_COMMAND;
  return typeof c==='string'&&c.trim()?c.trim():'orca';
}
export async function orca(args) {
  // worker-start waits up to 60 s for the agent; a shorter limit here would turn slow starts into unknown launches.
  const timeout=args[1]==='worker-start'?120000:30000;
  const {stdout}=await exec(orcaCommand(),args,{timeout,maxBuffer:1024*1024,shell:false});
  return JSON.parse(stdout);
}
export function availableRegistry(registry,state,limits={}) {
  const records=state.records;
  return registry.map(m=>{
    const cap=limits.providerCalls?.[m.agent];
    // Legacy records lack a provider; fail closed when enabling a shared provider allocation mid-period.
    const unknown=records.some(r=>r.kind==='worker'&&!r.provider);
    const remaining=cap===undefined?Infinity:unknown?0:cap-records.filter(r=>r.kind==='worker'&&r.provider===m.agent).length;
    // Prepaid credit: a model whose estimated cost no longer fits in what is left is switched off.
    const cash=cashLeft(state,limits,m.agent);
    const affordable=cash===null||cash.leftMicros>=(m.costMicros??0);
    return {...m,quota:affordable?Math.min(m.quota-records.filter(r=>r.modelId===m.id).length,remaining):0};
  });
}
export function effectiveEmployee(task,profile) {
  if(task.employeeId===undefined)return profile.employeeId??'default';
  if(!validEmployeeId(task.employeeId))throw Error('Invalid task employeeId');
  if(!Array.isArray(profile.employees)||!profile.employees.includes(task.employeeId))throw Error('Task employeeId is not in profile employees allowlist');
  return task.employeeId;
}
export function plan(task,profile,registry,state,limits,advice=null) {
  const employeeId=effectiveEmployee(task,profile);
  return {...route(task,profile,availableRegistry(registry,state,limits),{micros:limits.micros-state.spent,calls:Math.min(limits.calls-state.calls,limits.taskCalls-state.records.filter(r=>r.taskId===task.id).length,employeeCap(limits,employeeId)-state.records.filter(r=>r.employeeId===employeeId).length)},advice,state),employeeId};
}
// Preserve raw percentages independently of the windows or pacing used for routing.
export function usageSnapshot(rateLimits,provider){
  const usage=rateLimits?.[provider];
  if(!usage||usage.error||(usage.status!==undefined&&usage.status!=='ok'))return undefined;
  const windows={};
  for(const name of ['session','weekly','monthly']){
    const window=usage[name];
    if(Number.isFinite(window?.usedPercent))windows[name]={usedPercent:window.usedPercent,resetsAt:window.resetsAt};
  }
  return Object.keys(windows).length?windows:undefined;
}
export async function launch({task,profile,registry,store,live=false,jev=null,runner=orca,rateLimits,corpAdmission}) {
  if(typeof task.id!=='string'||!/^task_[A-Za-z0-9_-]+$/.test(task.id))throw Error('Expected an existing Orca task ID');
  const employeeId=effectiveEmployee(task,profile);
  placementArgs(task.placement);
  if(task.runId!==undefined)runArg(task.runId);
  if(live)checkCorpAdmission(corpAdmission,task);
  // Dry runs can show hypothetical aliases; live runs only consider verified host settings.
  const eligibleRegistry=live?registry.filter(isHostVerified):registry;
  let state=store.snapshot(), selected=plan(task,profile,eligibleRegistry,state,store.limits);
  if(selected.status!=='selected'||!live)return selected;
  if(state.records.some(r=>r.taskId===task.id&&r.kind==='worker'&&r.status!=='settled'))throw Error('Task has unresolved dispatch');
  // Consume before any billable advice, reservation or external launch. No retry on error.
  consumeCorpAdmission(corpAdmission,task);
  // Explicit administrator-approved summary only; never forward raw source, soul or memory.
  if(!profile.pin&&profile.learning?.enabled!==true&&jev?.enabled&&jev.key&&task.cloudDecisionAllowed===true&&!task.localOnly&&typeof task.publicSummary==='string'&&task.publicSummary.length<=2000) {
    const candidates=availableRegistry(eligibleRegistry,state,store.limits).filter(m=>
      candidateIds(task,profile).includes(m.id)&&
      m.hostVerified===true&&
      route(task,{...profile,functions:{[task.function]:[m.id]}},[m],
        {micros:store.limits.micros-state.spent-jev.costMicros,calls:store.limits.calls-state.calls-1},null,state).status==='selected');
    if(candidates.length>1&&candidates.length<=32&&Number.isSafeInteger(jev.costMicros)&&jev.costMicros>=0&&state.records.filter(r=>r.taskId===task.id).length+1<store.limits.taskCalls&&state.records.filter(r=>r.modelId==='__jev__').length<jev.quota&&state.records.filter(r=>r.employeeId===employeeId).length+1<employeeCap(store.limits,employeeId)) {
      const id=randomUUID();
      store.reserve({id,taskId:task.id,modelId:'__jev__',micros:jev.costMicros,quota:jev.quota,kind:'decision',employeeId});
      const advice=await decide({summary:task.publicSummary,candidates,key:jev.key,model:jev.model,fetcher:jev.fetcher});
      // Estimate retained until operator reconciles actual billed usage.
      // Deferral is decided before spending a call on advice.
      state=store.snapshot();selected=plan({...task,waitUntil:undefined},profile,eligibleRegistry,state,store.limits,advice);
      if(selected.status!=='selected')return selected;
    }
  }
  const model=selected.model;
  if(model.hostVerified!==true)throw Error('Model must be verified on execution host');
  const args=dispatchArgs(task.id,model,task.placement,task.runId);
  await runner(['status','--json']);
  const id=randomUUID();
  store.reserve({
    id,taskId:task.id,modelId:model.id,micros:model.costMicros,quota:registry.find(m=>m.id===model.id).quota,
    employeeId,provider:model.agent,pinnedBot:profile.pin?.bot,
    learning:profile.learning?.enabled===true?learningMeta(task,profile,model,selected.reason):undefined,
    escalationReason:selected.escalationReason,usageAtLaunch:usageSnapshot(rateLimits,model.agent),
  });
  try {
    const receipt=await runner(args);
    const result=receipt.result??receipt;
    const rawDispatch=receiptDispatchIds(result)[0];
    const dispatchId=typeof rawDispatch==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(rawDispatch)?rawDispatch:undefined;
    // Orca 1.4.280 reports the effective launch under worker.startOptions; confirm with worker-show if absent.
    // A launchModel:false agent sets its own model: Orca cannot report one, so only the agent and dispatch are checked.
    const own=model.launchModel===false;
    let effective=result.launch?.effective??result.worker?.startOptions?.launch?.effective,shown;
    if(own&&dispatchId)shown=await shownWorker(runner,dispatchId);
    else if(!effective&&dispatchId)effective=await shownLaunch(runner,dispatchId);
    if(own?wrongAgent(model,result,shown)||typeof dispatchId!=='string':!effective||effective.model!==model.modelId||(model.effort&&effective.effort!==model.effort)||typeof dispatchId!=='string') {
      store.mark(id,'unknown',typeof dispatchId==='string'?dispatchId:null);
      return {status:'unknown',id,employeeId,reason:'Unverified launch receipt; inspect Orca before retry'};
    }
    store.mark(id,'dispatched',dispatchId);
    return {status:'dispatched',id,dispatchId,modelId:model.id,employeeId,...(own&&{modelUnconfirmed:true})};
  } catch(e) {
    store.mark(id,'unknown');
    await noteQuotaError(store,model.agent,[e?.message,e?.stdout,e?.stderr].join('\n'),'launch of '+model.id);
    return {status:'unknown',id,employeeId,reason:'Launch outcome uncertain; inspect Orca before retry'};
  }
}
// Agents Orca names for a worker, wherever its receipt or worker-show puts one. Orca documents no agent
// field, so every plausible place is read and only those present are compared.
const agentsShown=x=>[x?.worker?.startOptions?.agent,x?.worker?.startOptions?.launch?.agent,x?.worker?.agent,x?.launch?.effective?.agent,x?.worker?.startOptions?.launch?.effective?.agent].filter(a=>typeof a==='string');
const wrongAgent=(model,...shown)=>shown.flatMap(agentsShown).some(a=>a!==model.agent);
// `pick`: choose a model for a worker the caller starts itself, and reserve its ledger entry.
// The entry stays unverified (and teaches nothing) until it is attached, settled and verified.
export async function pickStart({task,profile,registry,store,rateLimits,record=true,repo,owner,corpAdmission}){
  denyManagedAlternative(corpAdmission,'pick');
  effectiveEmployee(task,profile);
  const verified=registry.filter(isHostVerified);
  const repoLock=record&&task.function==='coding'&&repo!==undefined?repositoryAt(repo):undefined;
  const state=store.snapshot();
  const selected=plan(task,profile,verified,state,store.limits);
  if(selected.status!=='selected'||!record)return selected;
  const model=selected.model,id=randomUUID();
  launchFlags(model);
  await whenUnlocked(()=>store.reserve({
    // The Orca task does not exist yet; attach replaces this placeholder.
    id,taskId:'pick_'+id,modelId:model.id,micros:model.costMicros,quota:registry.find(m=>m.id===model.id).quota,
    employeeId:selected.employeeId,provider:model.agent,source:'pick',pickFunction:task.function,pickOwner:owner,pinnedBot:profile.pin?.bot,repoLock,
    learning:profile.learning?.enabled===true?learningMeta(task,profile,model,selected.reason):undefined,
    escalationReason:selected.escalationReason,usageAtLaunch:usageSnapshot(rateLimits,model.agent),
  }));
  return {...selected,reservationId:id};
}
function receiptDispatchIds(result){
  return [result?.dispatchId,result?.dispatch?.id,result?.worker?.dispatchId].filter(id=>id!=null);
}

function dispatchFromStartReceipt(receipt){
  const result=receipt?.result,ids=receiptDispatchIds(result);
  if(receipt?.ok!==true||(result?.state!==undefined&&result.state!=='ready')||!ids.length||ids.some(id=>id!==ids[0])){
    throw Error('Expected a ready Orca worker-start JSON receipt with one consistent dispatch ID; inspect Orca before retrying or releasing the pick');
  }
  return ids[0];
}

// Orca's local Git worktree IDs use <repo-id>::<absolute path>.
function workspacePath(id){
  if(typeof id!=='string')return undefined;
  const separator=id.indexOf('::'),path=id.slice(separator+2);
  return separator>0&&isAbsolute(path)?path:undefined;
}
// The folder the worker runs in, or undefined for a remote host or when Orca names no folder.
function attachedWorkspace(shown,startReceipt){
  const host=shown.dispatch.hostScope?.kind;
  if(host&&host!=='local')return undefined;
  const workspace=shown.worker?.worktreeId??shown.projection?.workspace?.id;
  const path=workspacePath(workspace);
  if(!path)return undefined;
  const reported=startReceipt?.result?.workspace;
  if(workspacePath(reported)&&reported!==workspace)throw Error('Orca dispatch workspace does not match the start receipt');
  return path;
}
function attachedRepository(shown,startReceipt){
  const path=attachedWorkspace(shown,startReceipt);
  if(!path)return undefined;
  try{return repositoryAt(path);}
  catch{return undefined;} // The workspace may be a folder, or already removed.
}
// The branch the worker's own workspace is on. Detached or unreadable, it records none, so no PR is credited to the worker.
function attachedBranch(shown,startReceipt){
  const path=attachedWorkspace(shown,startReceipt);
  if(!path)return undefined;
  try{return branchAt(path);}
  catch{return undefined;}
}

const EFFORTS=['low','medium','high','xhigh','max'];
// The model that ran, when Orca shows the picked model at its picked effort or a lower one the registry lists.
// A higher effort is refused: the reservation was priced for the lower one. Returns undefined when efforts match.
function effortRan(registry,model,effective,dispatchId){
  if(!model.effort||effective.effort===model.effort)return undefined;
  const shown=effective.effort,rank=EFFORTS.indexOf(shown),picked=EFFORTS.indexOf(model.effort);
  if(rank<0)throw Error(`Orca shows no known effort for dispatch ${dispatchId}; the pick reserved effort ${model.effort} for ${model.modelId}`);
  if(rank>picked)throw Error(`Orca ran effort ${shown}, but the pick reserved effort ${model.effort} for ${model.modelId}. A worker above the picked effort is refused and not recorded, and the pick stays reserved for a hand reconciliation of dispatch ${dispatchId}. Do not release it: the worker started`);
  const ran=registry.find(m=>m.agent===model.agent&&m.modelId===model.modelId&&m.effort===shown);
  if(!ran)throw Error(`Orca ran effort ${shown}, but the registry has no ${shown} entry for ${model.modelId}, so the run cannot be recorded. Add that entry to the config, then attach again`);
  return ran;
}

// Tie a pick reservation to the worker that was started from it, when Orca shows the picked model and an effort
// no higher than the pick. A lower effort is recorded as the model that ran, with the picked model and a note kept.
export async function attachPick({store,registry,id,dispatchId,startReceipt,runner=orca}){
  if(startReceipt!==undefined)dispatchId=dispatchFromStartReceipt(startReceipt);
  if(typeof dispatchId!=="string"||!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(dispatchId))throw Error("Invalid dispatch ID");
  const r=store.snapshot().records.find(x=>x.id===id);
  if(!r||r.source!=='pick'||r.status!=='reserved')throw Error('Only an unattached pick reservation can be attached');
  const model=registry.find(m=>m.id===r.modelId);
  const x=await runner(['orchestration','worker-show','--environment','local','--dispatch',dispatchId,'--json','--full']);
  const shown=x.result??x,dispatch=shown.dispatch,effective=shown.worker?.startOptions?.launch?.effective;
  if(!dispatch||dispatch.id!==dispatchId||typeof dispatch.taskId!=='string')throw Error('Orca does not show this dispatch');
  const expectedTask=startReceipt?.result?.taskId??startReceipt?.result?.dispatch?.taskId;
  if(expectedTask!==undefined&&dispatch.taskId!==expectedTask)throw Error('Orca dispatch task does not match the start receipt');
  if(!model)throw Error('The picked model is not in the registry; restore it before attaching');
  const own=model.launchModel===false;
  if(own){if(wrongAgent(model,shown))throw Error(`Orca shows a different agent than the picked ${model.agent} for this dispatch`);}
  else if(!effective||effective.model!==model.modelId)throw Error('Orca does not show the picked model for this dispatch');
  const ran=own?undefined:effortRan(registry,model,effective,dispatchId);
  // Guard against attaching an earlier worker; a minute of slack covers clock rounding.
  if(!(orcaTime(dispatch.dispatchedAt??dispatch.createdAt)>=Date.parse(r.at)-60000))throw Error('Dispatch started before this pick');
  const repo=r.pickFunction==='coding'?attachedRepository(shown,startReceipt):undefined;
  const branch=r.pickFunction==='coding'?attachedBranch(shown,startReceipt):undefined;
  const note=ran&&`Pick reserved ${model.id} (effort ${model.effort}); Orca ran ${ran.id} at effort ${ran.effort} for dispatch ${dispatchId}. The record shows what ran, so learning credits that model.`;
  const attached=await whenUnlocked(()=>store.attach(id,{taskId:dispatch.taskId,dispatchId,repo,branch,
    ran:ran&&{id:ran.id,micros:ran.costMicros,quota:ran.quota,identity:modelIdentity(ran),note}}));
  // A note saved before the worker started now runs under this dispatch.
  await linkHandoff({store,pickId:id});
  return own?{...attached,modelUnconfirmed:true}:attached;
}
// Effective launch settings as Orca records them for a dispatch, or undefined.
export async function shownLaunch(runner,dispatchId){return (await shownWorker(runner,dispatchId))?.worker?.startOptions?.launch?.effective;}
// What Orca shows for a dispatch, or undefined when it cannot be read.
export async function shownWorker(runner,dispatchId){
  try{const shown=await runner(['orchestration','worker-show','--environment','local','--dispatch',dispatchId,'--json','--full']);return shown.result??shown;}
  catch{return undefined;}
}
// Operator reconciliation of an 'unknown' launch: only when Orca shows the expected model and effort.
export async function reconcileLaunch({store,registry,id,runner=orca}){
  const r=store.snapshot().records.find(x=>x.id===id);
  if(!r||r.status!=='unknown'||typeof r.dispatchId!=='string')throw Error('Only an unknown launch with a dispatch ID can be reconciled');
  const model=registry.find(m=>m.id===r.modelId),shown=await shownWorker(runner,r.dispatchId),effective=shown?.worker?.startOptions?.launch?.effective;
  if(model?.launchModel===false){
    if(!shown||wrongAgent(model,shown))return {status:'unknown',id,reason:'Orca does not show the expected agent; inspect manually',effective:effective??null};
    return {status:'dispatched',...store.confirmDispatch(id,r.dispatchId),modelUnconfirmed:true};
  }
  if(!model||!effective||effective.model!==model.modelId||(model.effort&&effective.effort!==model.effort))return {status:'unknown',id,reason:'Orca does not show the expected model and effort; inspect manually',effective:effective??null};
  return {status:'dispatched',...store.confirmDispatch(id,r.dispatchId)};
}
// Settle dispatched workers once Orca has finished with them. Read-only towards Orca: it never reads
// or consumes mail and never starts, stops or retries a worker. A worker that sent worker_done is
// settled from the report Orca accepted. A worker Orca failed after its process stopped without a
// report is settled from Orca's own record with no outcome: a lost report says nothing about the work. Collect then checks each settled code worker's
// reported PR on GitHub and records the verified outcome (merged or closed) that feeds learning.
// A pick is settled only by the bot that made it (`owner`), or by an explicit `all` sweep. Launch
// records have no owner and settle as before.
export async function collect({store,runner=orca,gh=githubJson,rateLimits,owner,all=false,now=Date.now(),prSettleMs=PR_SETTLE_MS}){
  const runs=new Map(),settled=[],pending=[],checked=[];
  const tasksOf=async runId=>{
    if(!runs.has(runId)){const x=await runner(['orchestration','task-list','--environment','local','--run',runId,'--full','--json']);runs.set(runId,(x.result??x).tasks??[]);}
    return runs.get(runId);
  };
  const mine=r=>!(r.source==='pick'&&!all&&!(owner!==undefined&&r.pickOwner===owner));
  for(const r of store.snapshot().records.filter(r=>r.kind==='worker')){
    const ref={id:r.id,taskId:r.taskId,dispatchId:r.dispatchId??null,modelId:r.modelId};
    if(!mine(r)){
      // Another bot's pick is not this caller's to settle. A pick nobody named is left for an explicit sweep.
      if(r.pickOwner===undefined&&r.status!=='settled')pending.push({...ref,status:r.status,reason:'Pick has no owner; only collect --all can settle it'});
      continue;
    }
    if(r.status==='settled'){
      if(r.report)settled.push({...ref,costBasis:r.costBasis,actualMicros:r.actualMicros,report:r.report});
      const c=await checkPullRequest({store,runner,gh,record:r,now,prSettleMs});
      if(c)checked.push({...ref,...c});
      continue;
    }
    // The benchmark runner settles its own runs; their dispatch IDs are unknown to Orca.
    if(r.source==='benchmark'){pending.push({...ref,status:r.status,reason:'Unfinished benchmark run; settle it by hand'});continue;}
    if(r.source==='pick'&&r.status==='reserved'){pending.push({...ref,status:r.status,reason:'Pick not attached; attach its dispatch, or release it if no worker started'});continue;}
    // Reserved and unknown launches are never settled automatically.
    if(r.status!=='dispatched'){pending.push({...ref,status:r.status,reason:'Launch unconfirmed; inspect Orca and reconcile'});continue;}
    try{
      const x=await runner(['orchestration','worker-show','--environment','local','--dispatch',r.dispatchId,'--full','--json']);
      const shown=x.result??x,report=acceptedReport(r,shown);
      // Only Orca's error fields: the task text may itself mention quota errors.
      await noteQuotaError(store,r.provider,JSON.stringify([shown.dispatch?.lastError,shown.dispatch?.last_error,shown.worker?.lastError,shown.worker?.last_error]),'dispatch '+r.dispatchId);
      if(!report.runId){pending.push({...ref,status:r.status,reason:report.reason});continue;}
      const found=reportFor(report,await tasksOf(report.runId),r.taskId);
      if(!found.report){
        const ended=unreportedEnd(shown,report.status);
        if(!ended){pending.push({...ref,status:r.status,reason:found.reason});continue;}
        // Orca failed this dispatch itself after the agent stopped. A missing worker_done is not evidence the
        // work failed (reports get lost while the work is fine), so no outcome is recorded; the note keeps why.
        const note=`Orca failed dispatch ${r.dispatchId} (${ended.lastFailure}) after its agent stopped with no worker_done; no outcome recorded by collect`;
        const done=await whenUnlocked(()=>store.settleUnreported(r.id,r.dispatchId,ended,usageSnapshot(rateLimits,r.provider),note));
        settled.push({...ref,costBasis:done.costBasis,actualMicros:done.actualMicros,report:done.report});
        continue;
      }
      if(found.report.outcome==='failed')await noteQuotaError(store,r.provider,found.report.subject+'\n'+found.report.body,'report of '+r.dispatchId);
      const done=await whenUnlocked(()=>store.settleReported(r.id,r.dispatchId,found.report,usageSnapshot(rateLimits,r.provider)));
      settled.push({...ref,costBasis:done.costBasis,actualMicros:done.actualMicros,report:done.report});
      const c=await checkPullRequest({store,runner,gh,record:done,now,shown,prSettleMs});
      if(c)checked.push({...ref,...c});
    }catch(e){pending.push({...ref,status:r.status,reason:'Collect failed: '+String(e?.message??e).slice(0,300)});}
  }
  return {settled,pending,checked,unverified:unverified(store.snapshot().records.filter(mine),now)};
}
// Settled jobs that could feed learning but have no checked outcome yet, oldest first, so a coordinator
// sees what to verify. A job whose reported PR is still being checked says until when.
function unverified(records,now){
  return records.filter(r=>r.kind==='worker'&&r.status==='settled'&&r.settledFrom==='dispatched'&&r.learning&&typeof r.dispatchId==='string'&&!r.outcome)
    .map(r=>{
      const since=Date.parse(r.settledAt??r.attachedAt??r.at),recheck=Date.parse(r.prRecheckAt);
      const checking=r.report&&!['none','superseded'].includes(r.prCheck)&&prNumbers(r.report.subject+'\n'+r.report.body,r.repoLock?.origin).length>0;
      return {id:r.id,dispatchId:r.dispatchId,bot:r.pickOwner??r.employeeId??null,modelId:r.modelId,settledAt:r.settledAt??null,
        ageHours:Number.isFinite(since)?Math.round((now-since)/360000)/10:null,
        ...(checking?{waitingFor:Number.isFinite(recheck)&&recheck>now?`PR check until ${r.prRecheckAt}`:'PR check on next collect'}:{})};
    })
    .sort((a,b)=>(b.ageHours??0)-(a.ageHours??0));
}
function acceptedReport(record,shown){
  const d=shown.dispatch,handle=shown.worker?.agentTerminalHandle;
  if(!d||d.id!==record.dispatchId||d.taskId!==record.taskId)return {reason:'Orca dispatch does not match the reservation'};
  if(!['completed','failed'].includes(d.status))return {reason:'Worker still running'};
  if(typeof handle!=='string'||!handle||typeof d.runId!=='string')return {reason:'Orca receipt lacks worker identity'};
  return {runId:d.runId,handle,status:d.status};
}
// A failed dispatch with no worker_done whose agent Orca has seen stop. Anything less certain stays pending.
function unreportedEnd(shown,status){
  const w=shown.worker??{},observed=shown.observation?.status;
  const stopped=observed==='exited'||(observed===undefined&&(w.state==='stopped'||w.stage==='process_stopped'));
  if(status!=='failed'||!stopped)return undefined;
  const lastFailure=typeof shown.dispatch.lastFailure==='string'&&shown.dispatch.lastFailure?shown.dispatch.lastFailure.slice(0,64):'unknown';
  return {lastFailure};
}
// Wall time of a dispatch from Orca, else from the ledger's own timestamps.
function wallTime(d,r){
  const a=orcaTime(d?.dispatchedAt),b=orcaTime(d?.completedAt);
  if(Number.isFinite(a)&&Number.isFinite(b)&&b>=a)return Math.round(b-a);
  const c=Date.parse(r.attachedAt??r.at),e=Date.parse(r.settledAt??new Date().toISOString());
  return Number.isFinite(c)&&Number.isFinite(e)&&e>=c?e-c:0;
}
export async function githubJson(args){
  const {stdout}=await exec('gh',args,{timeout:30000,maxBuffer:1024*1024,shell:false});
  return JSON.parse(stdout);
}
// PR numbers a report cites for one GitHub repository (`origin` as recorded on the pick).
export function prNumbers(text,origin){
  const repo=/^github\.com\/([^/]+\/[^/]+)$/.exec(origin??'')?.[1];
  if(!repo||typeof text!=='string')return [];
  const found=new Set();
  for(const m of text.matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g))if(m[1].toLowerCase()===repo)found.add(Number(m[2]));
  const bare=text.replace(/https?:\/\/\S+|github\.com\/\S+/g,' ');
  for(const m of bare.matchAll(/\b(?:PRs?|pull requests?)\s*#?(\d+)\b/gi))found.add(Number(m[1]));
  return [...found].filter(n=>Number.isSafeInteger(n)&&n>0).sort((a,b)=>a-b).slice(0,5);
}
const PR_RECHECK_MS=15*60000,DAY_MS=86400000;
export const PR_SETTLE_MS=3*DAY_MS;
// The settle window from a runtime config's `collect.prSettleDays` (default 3).
export function prSettleMs(config){
  const days=config?.collect?.prSettleDays;
  if(days===undefined)return PR_SETTLE_MS;
  if(typeof days!=='number'||!Number.isFinite(days)||days<0)throw Error('collect.prSettleDays must be a number of days, 0 or more');
  return days*DAY_MS;
}
// A reference to PR `n` in PR text: `#n`, `owner/repo#n` or a `/pull/n` link.
const citesPr=(text,n)=>new RegExp(`#${n}(?!\\d)|/pull/${n}(?!\\d)`).test(text??'');
const FIX_TITLE=/\b(fix(es|ed|ing)?|hotfix|bug|regression|broke|broken|repair|follow[- ]?up)\b/i;
// A later PR fixing `p`: it cites p (or p's branch) and says it fixes or follows up on it.
function fixesPr(o,p){
  const text=`${o.title??''}\n${o.body??''}`,branch=p.headRefName??'';
  const cites=citesPr(text,p.number)||(branch.length>=6||branch.includes('/'))&&text.includes(branch);
  return cites&&(FIX_TITLE.test(o.title??'')||new RegExp(`\\b(fix(es|ed)?|follow[- ]?up(?: to| for| on)?)\\s+(?:PR\\s*)?#${p.number}(?!\\d)`,'i').test(o.body??''));
}
// What happened to merged PR `p` within the settle window: a revert (commit or merged revert PR) or a fix PR.
function aftermath(p,others,commits,settleMs){
  const oid=String(p.mergeCommit?.oid??'').toLowerCase(),at=Date.parse(p.mergedAt);
  for(const c of commits){
    const m=/This reverts commit ([0-9a-f]{7,40})/i.exec(c?.commit?.message??'');
    if(m&&oid&&oid.startsWith(m[1].toLowerCase()))return `PR #${p.number} reverted by commit ${String(c.sha).slice(0,7)}`;
  }
  const revert=others.find(o=>o.state==='MERGED'&&/^revert\b/i.test(o.title??'')&&citesPr(`${o.title}\n${o.body}`,p.number));
  if(revert)return `PR #${p.number} reverted by PR #${revert.number}`;
  const fix=others.find(o=>['OPEN','MERGED'].includes(o.state)&&!/^revert\b/i.test(o.title??'')&&Date.parse(o.createdAt)>at&&Date.parse(o.createdAt)<=at+settleMs&&fixesPr(o,p));
  if(fix)return `PR #${p.number} followed by fix PR #${fix.number} within ${+(settleMs/DAY_MS).toFixed(2)} days`;
  return undefined;
}
// Verified outcome from GitHub for a settled code worker that reported a PR in the repository recorded on its pick.
// Bots merge their own PRs, so a merge alone says little: it counts only once it has held up for the settle
// window (default 3 days). After the window, a merge with no revert and no follow-up fix PR is a success, and a
// reverted or fixed-after merge is a failure. A PR closed without merge is a failure after the same window,
// unless a merged PR references it (or reuses its branch): then it was superseded and records no outcome.
// Open PRs are checked again every 15 minutes; merged or closed ones when their window ends. Only PRs opened
// after the pick, on the worker's own branch, count: a worker cannot claim an older merged PR, or one another
// worker on the same repo opened. A record with no recorded branch gets no PR outcome. Returns what was recorded, if anything.
export async function checkPullRequest({store,runner=orca,gh=githubJson,record:r,now=Date.now(),shown,prSettleMs=PR_SETTLE_MS}){
  if(r.outcome||!r.report||!r.learning||r.settledFrom!=='dispatched'||typeof r.dispatchId!=='string')return undefined;
  const numbers=prNumbers(r.report.subject+'\n'+r.report.body,r.repoLock?.origin);
  if(!numbers.length||['none','superseded'].includes(r.prCheck))return undefined;
  const due=r.prRecheckAt?Date.parse(r.prRecheckAt):Date.parse(r.prCheckedAt)+PR_RECHECK_MS;
  if(now<due)return undefined;
  const repo=r.repoLock.origin.slice('github.com/'.length),since=Date.parse(r.at)-60000;
  // A PR counts only from the worker's own branch: another worker on the same repo can cite a PR it opened.
  const ownBranch=pr=>!!r.branch&&pr?.headRefName===r.branch;
  // Workers whose runs overlapped on one branch (a shared workspace) cannot be told apart: neither is credited.
  const end=x=>Date.parse(x.settledAt??new Date(now).toISOString());
  const shared=!!r.branch&&store.snapshot().records.some(x=>x.id!==r.id&&typeof x.dispatchId==='string'&&x.branch===r.branch
    &&x.repoLock?.origin===r.repoLock.origin&&Date.parse(x.at)<end(r)&&Date.parse(r.at)<end(x));
  const mark=(at,extra={})=>whenUnlocked(()=>store.update(s=>{const x=s.records.find(x=>x.id===r.id);if(!x)return;x.prCheckedAt=new Date(now).toISOString();x.prRecheckAt=new Date(at).toISOString();Object.assign(x,extra);}));
  let prs=[];
  try{
    for(const n of numbers){
      const pr=await gh(['pr','view',String(n),'--repo',repo,'--json','number,state,createdAt,mergedAt,closedAt,mergeCommit,headRefName,title,url']);
      if(Date.parse(pr?.createdAt)>=since&&!shared&&ownBranch(pr))prs.push(pr);
    }
  }catch{await mark(now+PR_RECHECK_MS);return undefined;}
  // No PR from this run: never check again.
  if(!prs.length){await mark(now+PR_RECHECK_MS,{prCheck:'none'});return undefined;}
  const merged=prs.filter(p=>p.state==='MERGED'),closed=prs.filter(p=>p.state==='CLOSED');
  if(prs.some(p=>p.state==='OPEN')||!merged.length&&!closed.length){await mark(now+PR_RECHECK_MS);return undefined;}
  const settleAt=Math.max(...[...merged.map(p=>Date.parse(p.mergedAt)),...closed.map(p=>Date.parse(p.closedAt))].filter(Number.isFinite),since)+prSettleMs;
  if(now<settleAt){await mark(settleAt);return undefined;}
  let others,commits=[];
  try{
    others=(await gh(['pr','list','--repo',repo,'--state','all','--limit','100','--json','number,title,body,state,createdAt,mergedAt,headRefName'])).filter(p=>!numbers.includes(p.number));
    if(merged.length){
      const first=new Date(Math.min(...merged.map(p=>Date.parse(p.mergedAt)))).toISOString();
      commits=await gh(['api',`repos/${repo}/commits?since=${first}&per_page=100`]);
    }
  }catch{await mark(now+PR_RECHECK_MS);return undefined;}
  let success,evidenceRef;
  const days=`${+(prSettleMs/DAY_MS).toFixed(2)} days`;
  if(merged.length){
    const harm=merged.map(p=>aftermath(p,others,Array.isArray(commits)?commits:[],prSettleMs)).filter(Boolean);
    const mergedText=merged.map(p=>`PR #${p.number} merged as ${String(p.mergeCommit?.oid??'').slice(0,7)||'unknown'} at ${p.mergedAt}`).join('; ');
    success=!harm.length;
    evidenceRef=success?`${mergedText}; held ${days} with no revert or follow-up fix`:`${mergedText}; then ${harm.join('; ')}`;
  }else{
    const supersededBy=closed.map(p=>others.find(o=>o.state==='MERGED'&&Date.parse(o.createdAt)>=since&&(citesPr(`${o.title}\n${o.body}`,p.number)||p.headRefName&&o.headRefName===p.headRefName)));
    if(supersededBy.every(Boolean)){
      await mark(now,{prCheck:'superseded',evidenceNote:closed.map((p,i)=>`PR #${p.number} closed and superseded by merged PR #${supersededBy[i].number}`).join('; ')+` in ${repo}; no outcome recorded by collect`});
      return undefined;
    }
    success=false;
    evidenceRef=closed.map(p=>`PR #${p.number} closed without merge`).join('; ');
  }
  evidenceRef=(evidenceRef+` in ${repo}; checked by collect with gh`).slice(0,1000);
  if(!shown){try{const x=await runner(['orchestration','worker-show','--environment','local','--dispatch',r.dispatchId,'--json','--full']);shown=x.result??x;}catch{}}
  try{
    await whenUnlocked(()=>store.verify(r.id,{success,evidenceRef,durationMs:wallTime(shown?.dispatch,r),quotaFraction:sessionDrain(r)},'collect'));
  }catch(e){if(/Already verified/.test(e.message))return undefined;throw e;}
  return {success,evidenceRef};
}
// The task result must be a worker report, from this dispatch's own agent, agreeing with the dispatch.
function reportFor({handle,status},tasks,taskId){
  const task=tasks.find(t=>t.id===taskId);
  let x;try{x=JSON.parse(task?.result);}catch{}
  const outcome=status==='completed'?'succeeded':'failed';
  if(!x||x.provenance!=='worker_report'||x.reportedBy!==handle||x.outcome!==outcome||task.status!==status||typeof x.messageId!=='string')return {reason:'No accepted worker_done from this worker; inspect Orca'};
  const text=(v,n)=>typeof v==='string'?v.slice(0,n):'';
  return {report:{outcome,messageId:text(x.messageId,128),reportedBy:handle,subject:text(x.subject,300),body:text(x.body,4000)}};
}
// Orca writes some times as 'YYYY-MM-DD HH:MM:SS' in UTC without a zone; read them as UTC, not local time.
export function orcaTime(v){
  if(typeof v!=='string')return NaN;
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v)?v.replace(' ','T')+'Z':v);
}
// Wall time of a finished dispatch as Orca recorded it, or undefined.
export async function dispatchDuration(runner,dispatchId){
  const x=await runner(['orchestration','worker-show','--environment','local','--dispatch',dispatchId,'--json','--full']);
  const d=(x.result??x).dispatch,a=orcaTime(d?.dispatchedAt),b=orcaTime(d?.completedAt);
  return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?Math.round(b-a):undefined;
}
// Coordinator-verified outcome for a settled worker, found by reservation or dispatch ID; duration defaults
// to Orca's dispatch timing.
export async function verifyOutcome({store,input,runner=orca}){
  if(!input||typeof input.id!=='string')throw Error('Verification needs the reservation id or dispatch id');
  // The reservation ID, or the dispatch ID when exactly one record has it.
  const records=store.snapshot().records,byDispatch=records.filter(x=>x.dispatchId===input.id);
  const r=records.find(x=>x.id===input.id)??(byDispatch.length===1?byDispatch[0]:undefined);
  if(!r)throw Error('Unknown reservation');
  let durationMs=input.durationMs;
  if(durationMs===undefined&&typeof r.dispatchId==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(r.dispatchId))durationMs=await dispatchDuration(runner,r.dispatchId);
  const quotaFraction=input.quotaFraction===undefined?sessionDrain(r):input.quotaFraction;
  const {success,evidenceRef,humanIntervention,humanInterventionCount,regressionsIntroduced,tokens}=input;
  return store.verify(r.id,{success,durationMs,evidenceRef,humanIntervention,humanInterventionCount,regressionsIntroduced,tokens,quotaFraction});
}
export const sessionDrain=record=>windowDrain(record,'session');
export function broker(store,message,limit) {
  if(!message||!['taskId','sender','recipient','objective'].every(k=>typeof message[k]==='string'&&message[k].length>0)||message.recipient.startsWith('@')||JSON.stringify(message).length>32000)throw Error('Invalid or broadcast message');
  return store.update(s=>{
    const messages=s.messages.filter(m=>m.taskId===message.taskId);
    const verdict=admitMessage(message,new Set(messages.map(m=>m.hash)),limit-messages.length);
    if(verdict.status==='accepted')s.messages.push({...message,hash:verdict.hash,at:new Date().toISOString()});
    return verdict;
  });
}
