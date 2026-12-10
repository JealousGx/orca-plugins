import { createHash } from 'node:crypto';
import {estimateQuotaFraction,modelIdentity,rankModels,taskClass} from './learning.mjs';
import {validateCapacityOptions} from './capacity.mjs';
import {quotaBlock} from './quota.mjs';
import {providersOf} from './providers.mjs';

// A workload narrows the employee allowlist; it never grants new authority.
// Workload lists may hold peer groups (nested arrays) of equivalent models across providers;
// peers share a tier, and remaining plan capacity decides between them.
export function candidateTiers(task, profile) {
  const allowed = profile.functions[task.function] ?? [];
  const tiers = profile.workloads?.[task.function];
  const workload = task.workload ?? profile.defaultWorkloads?.[task.function];
  if (workload === undefined) return new Map(allowed.map((id,i) => [id,i]));
  if (!tiers || typeof workload !== 'string' || !Object.hasOwn(tiers,workload) || !Array.isArray(tiers[workload])) return new Map();
  const out = new Map();
  tiers[workload].forEach((entry,tier) => (Array.isArray(entry) ? entry : [entry]).forEach(id => { if (allowed.includes(id) && !out.has(id)) out.set(id,tier); }));
  return out;
}
export function candidateIds(task, profile) { return [...candidateTiers(task, profile).keys()]; }

// pick takes its names from the command line, so a typo is refused with the names the config accepts.
// A known function the authority does not allow is left to route, which refuses it as authority.
export function assertPickNames(task, profile) {
  const allowed = profile.allowedFunctions ?? [];
  const known = [...allowed, ...Object.keys(profile.functions ?? {}), ...Object.keys(profile.workloads ?? {})];
  if (!known.includes(task.function)) throw Error(`Unknown function "${task.function}". Valid functions: ${allowed.join(', ')}`);
  if (!allowed.includes(task.function) || task.workload === undefined) return;
  const table = profile.workloads?.[task.function];
  const names = table && typeof table === 'object' && !Array.isArray(table) ? Object.keys(table) : [];
  if (!names.includes(task.workload)) throw Error(`Unknown workload "${task.workload}" for function "${task.function}". Valid workloads: ${names.join(', ') || 'none configured'}`);
}

function windowReserve(reserve,provider,window='session') {
  if(typeof reserve==='number')return reserve;
  const value=reserve?.[provider];
  return (typeof value==='number'?value:value?.[window])??reserve?.default??0;
}

function waitDeadline(value) {
  if(value===undefined)return undefined;
  const match=typeof value==='string'&&/^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value);
  const deadline=match?Date.parse(value):NaN;
  if(!Number.isFinite(deadline)||new Date(match[1]).toISOString().slice(0,10)!==match[1])throw Error('Invalid waitUntil');
  return deadline;
}

export function isHostVerified(model) {
  return model.hostVerified===true&&typeof model.modelId==='string'&&Boolean(model.modelId.trim())&&model.modelId!=='REPLACE_WITH_HOST_ID';
}

// Optional effort caps (profile.effortCaps), for example {"opus": "low"}: automatic picks use a model whose ID
// or host model ID contains the name only at that effort or lower. An entry that states no effort counts as above.
// It still runs as the owner's own choice for a kind of work (profile.choices), which outranks the cap.
export const EFFORTS=['low','medium','high','xhigh','max'];
export function effortCapBlock(model, caps) {
  for (const [name, cap] of Object.entries(caps ?? {})) {
    if (!name || !`${model.id} ${model.modelId}`.toLowerCase().includes(name.toLowerCase())) continue;
    const at = EFFORTS.indexOf(model.effort);
    if (at < 0 || at > EFFORTS.indexOf(cap)) return `effort cap: ${name} above ${cap} effort runs only as the owner's choice for a kind of work`;
  }
  return null;
}

function deferUntilReset(skipped,tiers,selected,providerResets,deadline) {
  const now=Date.now();
  let bestTier=Infinity, earliest=Infinity, deferred;
  const selectedTier=selected?tiers.get(selected.id):Infinity;
  for(const {model,reason,until} of skipped){
    const tier=tiers.get(model.id);
    if(tier>=selectedTier||tier>bestTier||!isHostVerified(model))continue;
    if(tier<bestTier){
      bestTier=tier;
      earliest=Infinity;
      deferred=undefined;
    }
    const resetsAt=until??providerResets?.[model.agent];
    if(Number.isFinite(resetsAt)&&resetsAt>now&&resetsAt<=deadline&&resetsAt<earliest){
      earliest=resetsAt;
      deferred={status:'deferred',retryAt:new Date(resetsAt).toISOString(),provider:model.agent,modelId:model.id,reason};
    }
  }
  return deferred;
}

// Policy gate; reserve real capacity transactionally before execution.
export function route(task, profile, registry, budget, advice = null, state = {}) {
  const deadline=waitDeadline(task.waitUntil);
  const providers=providersOf(registry);
  if (!profile.allowedFunctions.includes(task.function)) return {status:'blocked',reason:'authority'};
  if (!Number.isSafeInteger(budget.micros) || budget.micros < 0 || !Number.isSafeInteger(budget.calls) || budget.calls < 1) return {status:'blocked',reason:'budget'};
  if(profile.providerCapacity!==undefined&&(
    !profile.providerCapacity||
    typeof profile.providerCapacity!=='object'||
    Array.isArray(profile.providerCapacity)||
    Object.entries(profile.providerCapacity).some(([k,v])=>
      !providers.includes(k)||!Number.isFinite(v)||v<0||v>1)))
    throw Error('Invalid provider capacity');
  if(profile.excludedProviders!==undefined&&(!Array.isArray(profile.excludedProviders)||profile.excludedProviders.some(p=>!providers.includes(p))))throw Error('Invalid excluded providers');
  if(profile.ownerOnlyProviders!==undefined&&(!Array.isArray(profile.ownerOnlyProviders)||profile.ownerOnlyProviders.some(p=>!providers.includes(p))))throw Error('Invalid owner-only providers');
  validateCapacityOptions(profile.capacityWindows,profile.capacityReserve,providers);
  if(profile.learning?.enabled===true)taskClass(task,profile);
  // Premium ("big gun") models need an operator-enabled entry AND a stated reason on the task.
  const stated = escalationReason(task);
  // Workloads the owner opened to premium models need no per-task reason; the workload is recorded instead.
  const workload = task.workload ?? profile.defaultWorkloads?.[task.function];
  const open = Array.isArray(profile.premiumWorkloads?.[task.function]) && profile.premiumWorkloads[task.function].includes(workload);
  const reason = stated ?? (open ? 'premium workload: '+task.function+'/'+workload : null);
  // A pinned bot has one candidate. The pin replaces the function and workload lists, so no fallback exists.
  const pin = profile.pin;
  // The owner's choice for this kind of work is tried alone first; if it cannot run, the normal list decides.
  const choice = pin ? undefined : ownerChoice(task, profile);
  if (choice && !state.skipChoice) {
    const chosen = route(task, {...profile, workloads: {...profile.workloads, [task.function]: {...profile.workloads?.[task.function], [workload]: [choice]}}, choices: undefined, ownerChosen: choice}, registry, budget, advice, state);
    if (chosen.status === 'selected') return {...chosen, reason: 'owner choice'};
    const rest = route(task, {...profile, choices: undefined}, registry, budget, advice, state);
    return {...rest, ownerChoiceSkipped: {modelId: choice, reason: chosen.reason}};
  }
  const tiers = pin ? new Map([[pin.model,0]]) : candidateTiers(task, profile);
  // Keep a reserve of each plan for the owner; a provider at or below it is skipped until it resets.
  const reserve = typeof profile.capacityReserve==='number' ? profile.capacityReserve : 0;
  const candidates=[...tiers.keys()].map(id=>registry.find(m=>m.id===id)).filter(m=>m&&!modelBlock(m,task,budget,{pin,reason,chosen:profile.ownerChosen,ownerOnly:profile.ownerOnlyProviders,effortCaps:profile.effortCaps}));
  const capacitySkipped=[],drainSkipped=[];
  const eligibleAfterDrain=candidates.filter(model=>{
    if(profile.excludedProviders?.includes(model.agent))return false;
    const block=quotaBlock(state,model.agent,profile.capacityReserve);
    if(block){
      capacitySkipped.push({model,reason:block.reason,until:block.until});
      return false;
    }
    const remaining=profile.providerCapacity?.[model.agent];
    if(remaining!==undefined&&remaining<=reserve){
      capacitySkipped.push({model,reason:'provider at or below reserve'});
      return false;
    }
    const drain=drainBlock(task,profile,model,state,remaining);
    if(!drain)return true;
    drainSkipped.push({modelId:model.id,provider:model.agent,...drain});
    capacitySkipped.push({model,reason:drain.reason});
    return false;
  });
  const drainDetails=drainSkipped.length?{drainSkipped}:{};
  // A stated reason is a request for escalation: choose among enabled premium models, else route normally.
  const premium = stated === null ? [] : eligibleAfterDrain.filter(m => m.premium === true);
  const eligible = premium.length ? premium : eligibleAfterDrain;
  const selection=selectModel(task,profile,eligible,advice,state,tiers,reason);
  const deferred=deadline===undefined?undefined:deferUntilReset(capacitySkipped,tiers,selection.model,profile.providerResets,deadline);
  if(pin&&!deferred&&selection.status!=='selected')return {...selection,...drainDetails,reason:pinUnavailable(pin,profile,registry,capacitySkipped)};
  return deferred??{...selection,...drainDetails};
}

// Would one more run of this model take a usage window down to its reserve? Each window's measured
// per-run drain is compared with what is really left in that same window (profile.providerWindows,
// from Orca's usage reading). Without per-window figures the session drain is compared with the
// provider's headroom, as before. Returns the details for drainSkipped, or null.
function drainBlock(task,profile,model,state,remaining){
  const reason='estimated drain reaches provider reserve';
  const windows=profile.providerWindows?.[model.agent];
  if(windows&&typeof windows==='object'){
    for(const [window,left] of Object.entries(windows)){
      if(!Number.isFinite(left))continue;
      const estimate=estimateQuotaFraction(task,profile,modelIdentity(model),state,window);
      if(estimate===null)continue;
      const threshold=windowReserve(profile.capacityReserve,model.agent,window);
      if(left-estimate-threshold>Number.EPSILON*left)continue;
      return {window,headroom:left,estimate,reserve:threshold,reason};
    }
    return null;
  }
  if(remaining===undefined)return null;
  const estimate=estimateQuotaFraction(task,profile,modelIdentity(model),state);
  if(estimate===null)return null;
  const threshold=windowReserve(profile.capacityReserve,model.agent);
  // Treat floating-point equality at the reserve as a skip.
  if(remaining-estimate-threshold>Number.EPSILON*remaining)return null;
  return {headroom:remaining,estimate,reserve:threshold,reason};
}

// Why a model cannot take this task, in plain words, or null when it can. route() and the routing view share it.
// `chosen` is the owner's choice for this work: it lifts effort caps and the owner-only provider rule.
// A bot pin also reaches an owner-only provider, but not a model above its effort cap.
export function modelBlock(m, task, budget, {pin=null, reason=null, chosen, ownerOnly, effortCaps}={}) {
  if (m.available !== true) return 'switched off';
  const capped = m.id !== chosen && effortCapBlock(m, effortCaps);
  if (capped) return capped;
  if (!pin && m.id !== chosen && ownerOnly?.includes(m.agent)) return `${m.agent} is kept for the owner's own choices and pins`;
  if (m.premium === true && reason === null) return 'premium model: needs a stated reason or an opened workload';
  if (!(m.quota > 0)) return 'out of quota or prepaid credit';
  if (!Number.isSafeInteger(m.costMicros) || m.costMicros < 0 || m.costMicros > budget.micros) return 'over the spending budget';
  if (!pin && !m.capabilities.includes(task.function)) return `not set up for ${task.function}`;
  if (m.strength < task.minStrength) return 'not strong enough for this task';
  if (m.contextTokens < task.contextTokens) return 'context window too small';
  if (task.localOnly && m.local !== true) return 'task must stay on the local model';
  return null;
}

// The owner's saved model for a function and workload (profile.choices[function][workload]), if any.
export function ownerChoice(task, profile) {
  const workload = task.workload ?? profile.defaultWorkloads?.[task.function];
  const id = profile.choices?.[task.function]?.[workload];
  return typeof id === 'string' && (profile.functions?.[task.function] ?? []).includes(id) ? id : undefined;
}

function pinUnavailable(pin,profile,registry,capacitySkipped) {
  const m=registry.find(x=>x.id===pin.model);
  const why=!m?'not in the registry or not host-verified':m.available!==true?'switched off':!(m.quota>0)?'out of quota or prepaid credit':
    profile.excludedProviders?.includes(m.agent)?m.agent+' is excluded':capacitySkipped[0]?.reason??'it does not meet the task or budget limits';
  return `${pin.bot} is pinned to ${pin.model}, which is unavailable (${why}); no other model is substituted`;
}

function selectModel(task,profile,eligible,advice,state,tiers,reason) {
  if (!eligible.length) return {status:'blocked',reason:'no eligible model'};
  if(profile.learning?.enabled===true){
    const ranked=rankModels(task,profile,eligible,state,tiers);
    // Learned routing does not allow an uncalibrated LLM choice to override observed outcomes.
    return {status:'selected',...ranked,reserveMicros:ranked.model.costMicros,...escalation(ranked.model,reason)};
  }
  // Operator-selected account preference, never inferred from subscription prices.
  // Preserve local-first routes and order within each provider.
  const rank = m => m.local === true ? 0 : m.agent==='opencode'&&profile.providerPreference!=='opencode'?3:!providersOf(eligible).includes(profile.providerPreference)||m.agent===profile.providerPreference?1:2;
  const headroom = m => profile.providerCapacity?.[m.agent] ?? 1;
  eligible.sort((a,b) => rank(a)-rank(b) || tiers.get(a.id)-tiers.get(b.id) || headroom(b)-headroom(a));
  const pick = advice && Number.isFinite(advice.confidence) && advice.confidence <= 1 && advice.confidence >= profile.minConfidence && eligible.find(m => m.id === advice.modelId);
  const model = pick || eligible[0];
  return {status:'selected',model,reason:pick?'decision advice':'profile preference',reserveMicros:model.costMicros,...escalation(model,reason)};
}

// A non-empty, bounded justification string, or null when the task gives none.
export function escalationReason(task) {
  const r = task.escalationReason;
  if (r === undefined) return null;
  if (typeof r !== 'string' || r.length > 500) throw Error('Invalid escalation reason');
  return r.trim() ? r.trim() : null;
}
const escalation = (model, reason) => model.premium === true ? {escalationReason: reason} : {};

// Where the worker runs. Default is the coordinator's workspace; a fresh worktree of a registered
// Orca repo isolates the worker. Strictly validated because it becomes CLI arguments.
export function placementArgs(placement) {
  if (placement === undefined) return ['--worktree','current'];
  if (!placement || typeof placement !== 'object' || Array.isArray(placement)) throw Error('Invalid placement');
  const {worktree, repo, name} = placement;
  if (worktree === 'current' && repo === undefined && name === undefined) return ['--worktree','current'];
  if (!['new-top-level','new-child'].includes(worktree)) throw Error('Invalid placement worktree');
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) throw Error('Invalid placement name');
  if (worktree === 'new-child') { if (repo !== undefined) throw Error('new-child takes no repo'); return ['--worktree','new-child','--name',name]; }
  if (typeof repo !== 'string' || !/^id:[0-9a-f-]{36}$/.test(repo)) throw Error('Invalid placement repo (use id:<repo-id>)');
  return ['--worktree','new-top-level','--repo',repo,'--name',name];
}

export function runArg(runId) {
  if (typeof runId !== 'string' || !/^run_[A-Za-z0-9_-]{1,100}$/.test(runId)) throw Error('Invalid run ID');
  return runId;
}

// The agent, model and effort flags of a worker-start. A row with `launchModel: false` names an agent that runs
// the model set in its own settings (modelId records which), so it passes only --agent. `effort: false` leaves
// the effort out for a caller that states it only in some cases; `modelId` overrides the ID passed.
export function launchFlags(model, {effort = true, modelId = model.modelId} = {}) {
  if (model.launchModel !== undefined && typeof model.launchModel !== 'boolean') throw new Error(`Row ${model.id}: launchModel must be true or false`);
  if (model.launchModel === false) {
    if (model.effort) throw new Error(`Row ${model.id}: launchModel false cannot set an effort, since Orca cannot pass one to an agent that picks its own model`);
    return ['--agent',model.agent];
  }
  return ['--agent',model.agent,'--model',modelId,...(effort && model.effort ? ['--effort',model.effort] : [])];
}

// Dry-run only; no subprocess or network calls.
export function dispatchArgs(taskId, model, placement, runId) {
  if (!taskId || !model.agent || !model.modelId) throw new Error('Missing task or host-verified model ID');
  const args = ['orchestration','worker-start','--environment','local','--task',taskId,...placementArgs(placement),...launchFlags(model)];
  if (runId !== undefined) args.push('--run',runArg(runId));
  return [...args,'--json'];
}

export function admitMessage(message, seen, remaining) {
  const hash = createHash('sha256').update(JSON.stringify([message.taskId,message.sender,message.recipient,message.objective,message.findings,message.decisions,message.blockers,message.evidence,message.responseRequired])).digest('hex');
  if (seen.has(hash)) return {status:'duplicate',hash};
  if (!Number.isSafeInteger(remaining) || remaining < 1) return {status:'blocked',hash};
  return {status:'accepted',hash};
}
