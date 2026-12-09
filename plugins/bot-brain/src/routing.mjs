// The owner's model routing controls: what each kind of work would get now, and validated changes.
// Dashboards call these through `cli.mjs routing`; they never edit the config themselves.
import {copyFileSync,existsSync,renameSync,writeFileSync} from 'node:fs';
import {candidateTiers,modelBlock,isHostVerified,ownerChoice} from './brain.mjs';
import {plan} from './runtime.mjs';
import {quotaBlock} from './quota.mjs';
import {USAGE_PROVIDERS} from './providers.mjs';

const premiumReason=(profile,fn,workload)=>Array.isArray(profile.premiumWorkloads?.[fn])&&profile.premiumWorkloads[fn].includes(workload)?'premium workload':null;

// Why the model cannot run right now as the owner's choice for this work, after the fixed limits, or null.
// Choosing a model lifts effort caps and the owner-only provider rule, so neither greys out an option.
function blockedNow(m,task,profile,state,budget){
  if(!isHostVerified(m))return 'not set up on this machine';
  const fixed=modelBlock(m,task,budget,{reason:premiumReason(profile,task.function,task.workload),chosen:m.id,effortCaps:profile.effortCaps});
  if(fixed)return fixed;
  if(profile.excludedProviders?.includes(m.agent))return `${m.agent} is turned off`;
  const q=quotaBlock(state,m.agent,profile.capacityReserve);
  if(q)return `${m.agent}: ${q.reason}`;
  const left=profile.providerCapacity?.[m.agent];
  const reserve=typeof profile.capacityReserve==='number'?profile.capacityReserve:0;
  if(left!==undefined&&left<=reserve)return `${m.agent} plan is at its reserve`;
  return null;
}

export function routingView({profile,registry,state,limits}){
  const budget={micros:limits.micros-state.spent};
  const verified=registry.filter(isHostVerified);
  const functions=profile.allowedFunctions.map(fn=>({
    function:fn,
    workloads:Object.keys(profile.workloads?.[fn]??{}).map(workload=>{
      const task={id:'task_routing_view',function:fn,workload,minStrength:1,contextTokens:500};
      const tiers=candidateTiers(task,profile);
      const p=plan(task,profile,verified,state,limits);
      const options=(profile.functions?.[fn]??[]).map(id=>{
        const m=registry.find(x=>x.id===id);
        if(!m)return {id,usable:false,why:'not in the model list'};
        const why=blockedNow(m,task,profile,state,budget);
        // Usable as a choice, but skipped by automatic picks (an effort cap or an owner-only provider).
        const onlyByChoice=why?null:modelBlock(m,task,budget,{reason:premiumReason(profile,fn,workload),ownerOnly:profile.ownerOnlyProviders,effortCaps:profile.effortCaps});
        return {id,agent:m.agent,modelId:m.modelId,effort:m.effort??null,usable:!why,why,inList:tiers.has(id),...(onlyByChoice?{onlyByChoice}:{})};
      });
      const listed=options.filter(o=>o.inList);
      const notAllowed=(profile.workloads[fn][workload]??[]).flat().filter(id=>!(profile.functions?.[fn]??[]).includes(id));
      return {
        workload,default:profile.defaultWorkloads?.[fn]===workload,
        choice:ownerChoice(task,profile)??null,
        now:p.status==='selected'?{id:p.model.id,agent:p.model.agent,modelId:p.model.modelId,effort:p.model.effort??null,reason:p.reason}:null,
        why:p.status==='selected'?null:noModelWhy(p,listed,notAllowed,fn),
        ownerChoiceSkipped:p.ownerChoiceSkipped??null,
        options,
      };
    }),
  }));
  const models=registry.map(m=>({id:m.id,agent:m.agent,modelId:m.modelId,effort:m.effort??null,on:m.available===true,
    canTurnOn:m.available!==true?turnOnBlock(m)===null:true,why:m.available===true?null:turnOnBlock(m)}));
  return {functions,models,ownerOnlyProviders:profile.ownerOnlyProviders??[]};
}

function noModelWhy(p,listed,notAllowed,fn){
  const parts=[];
  if(p.status==='deferred')return `waiting for ${p.provider} to reset at ${p.retryAt}`;
  if(p.reason&&p.reason!=='no eligible model')parts.push(p.reason);
  for(const d of p.drainSkipped??[])parts.push(drainWords(d));
  const off=listed.filter(o=>!o.usable&&!(p.drainSkipped??[]).some(d=>d.modelId===o.id));
  if(off.length)parts.push('the others are unavailable: '+off.map(o=>`${o.id} (${o.why})`).join(', '));
  const held=listed.filter(o=>o.usable&&o.onlyByChoice);
  if(held.length)parts.push('only an owner choice can use '+held.map(o=>`${o.id} (${o.onlyByChoice})`).join(', '));
  if(notAllowed.length)parts.push(`${notAllowed.join(', ')} ${notAllowed.length>1?'are':'is'} in this list but not allowed for ${fn}`);
  if(!listed.length)parts.push('no models are listed for this work');
  return parts.join('; ')||'no eligible model';
}

const pct=x=>`${Math.round(x*1000)/10}%`;
// One drain refusal in plain words, with where each number comes from.
export function drainWords(d){
  const where=d.window?`the ${d.provider} ${d.window} window`:`the ${d.provider} plan`;
  const left=d.window?`Orca's usage reading shows ${pct(d.headroom)} left there`:`its headroom is ${pct(d.headroom)}`;
  const reserve=d.reserve>0?` and the owner's reserve keeps ${pct(d.reserve)}`:'';
  return `${d.modelId}: one run uses about ${pct(d.estimate)} of ${where} (middle of its measured runs for this work); ${left}${reserve}`;
}

// Effort caps and owner-only providers limit automatic picks, not what may be turned on or chosen.
function turnOnBlock(m){
  if(!isHostVerified(m))return 'not set up on this machine';
  return null;
}

// Where the plan figures come from: each window as Orca reports it, the share kept back, and the
// paced figure that only orders providers (a long window used ahead of schedule counts for less).
export function usageView(rateLimits,capacity,reserve,list=USAGE_PROVIDERS){
  const providers={};
  for(const provider of list){
    const r=rateLimits?.[provider];
    if(!r||typeof r!=='object')continue;
    const windows={};
    for(const k of ['session','weekly','monthly'])if(Number.isFinite(r[k]?.usedPercent))
      windows[k]={usedPercent:r[k].usedPercent,left:pct((100-r[k].usedPercent)/100),resets:Number.isFinite(r[k].resetsAt)?new Date(r[k].resetsAt).toISOString():null,
        reserve:pct(typeof reserve==='number'?reserve:(typeof reserve?.[provider]==='number'?reserve[provider]:reserve?.[provider]?.[k])??reserve?.default??0)};
    providers[provider]={source:r.status==='ok'&&!r.error?'orca account list':`unreadable (${r.error??r.status})`,windows,
      rankingHeadroom:Number.isFinite(capacity?.[provider])?pct(capacity[provider]):null};
  }
  return {providers,note:'A provider is refused when a window is at its reserve, or when that window less its reserve cannot hold one more run as measured in that same window (the middle of at least three measured runs of that model on that work). rankingHeadroom is paced (a long window used ahead of schedule counts for less) and only orders providers.'};
}

// Validates and applies one change, returning a new config. Throws a plain-words Error when refused.
export function applyRoutingChange(config,change){
  const next=structuredClone(config),profile=next.profile;
  const fnCheck=fn=>{if(!profile.allowedFunctions.includes(fn))throw Error(`"${fn}" is not a kind of work this config allows`);};
  const wlCheck=(fn,wl)=>{if(!Object.hasOwn(profile.workloads?.[fn]??{},wl))throw Error(`"${wl}" is not a workload of ${fn}`);};
  if(change.action==='set'){
    const {function:fn,workload:wl,model:id}=change;
    fnCheck(fn);wlCheck(fn,wl);
    const m=next.registry.find(x=>x.id===id);
    if(!m)throw Error(`"${id}" is not a configured model`);
    if(!(profile.functions[fn]??[]).includes(id))throw Error(`${id} is not allowed for ${fn}`);
    if(!m.capabilities?.includes(fn))throw Error(`${id} is not set up for ${fn}`);
    const why=turnOnBlock(m)??(m.available!==true?'switched off; turn it on first':null);
    if(why)throw Error(`${id} cannot be chosen: ${why}`);
    profile.choices={...profile.choices,[fn]:{...profile.choices?.[fn],[wl]:id}};
  }else if(change.action==='reset'){
    const {function:fn,workload:wl}=change;
    fnCheck(fn);wlCheck(fn,wl);
    if(profile.choices?.[fn]){
      delete profile.choices[fn][wl];
      if(!Object.keys(profile.choices[fn]).length)delete profile.choices[fn];
      if(!Object.keys(profile.choices).length)delete profile.choices;
    }
  }else if(change.action==='model'){
    const {model:id,on}=change;
    if(typeof on!=='boolean')throw Error('say on or off');
    const m=next.registry.find(x=>x.id===id);
    if(!m)throw Error(`"${id}" is not a configured model`);
    if(on){const why=turnOnBlock(m);if(why)throw Error(`${id} cannot be turned on: ${why}`);}
    m.available=on;
  }else if(change.action==='provider'){
    // owner-only: automatic picks skip this provider; the owner's choices and bot pins still use it.
    const {provider,ownerOnly}=change;
    if(!next.registry.some(m=>m.agent===provider))throw Error(`"${provider}" is not a provider in this config`);
    const list=new Set(profile.ownerOnlyProviders??[]);
    if(ownerOnly)list.add(provider);else list.delete(provider);
    if(list.size)profile.ownerOnlyProviders=[...list];else delete profile.ownerOnlyProviders;
  }else if(change.action==='peer'){
    // peer: a model joins every function list and peer group its partner is in, and takes the partner's
    // work settings if it has none of its own (a discovered row). It stays switched off until turned on.
    const {model:id,with:partnerId}=change;
    if(id===partnerId)throw Error('a model cannot be its own peer');
    const m=next.registry.find(x=>x.id===id),partner=next.registry.find(x=>x.id===partnerId);
    if(!m)throw Error(`"${id}" is not a configured model`);
    if(!partner)throw Error(`"${partnerId}" is not a configured model`);
    const why=turnOnBlock(m);
    if(why)throw Error(`${id} cannot be a peer: ${why}`);
    if(!m.capabilities?.length){
      m.capabilities=[...partner.capabilities];
      for(const k of ['strength','contextTokens'])if(Number.isFinite(partner[k]))m[k]=partner[k];
    }
    let joined=0;
    for(const [fn,ids] of Object.entries(profile.functions??{}))if(ids.includes(partnerId)&&!ids.includes(id)){ids.splice(ids.indexOf(partnerId)+1,0,id);joined++;}
    for(const table of Object.values(profile.workloads??{}))for(const tiers of Object.values(table)){
      tiers.forEach((entry,i)=>{
        const group=Array.isArray(entry)?entry:[entry];
        if(group.includes(partnerId)&&!group.includes(id)){tiers[i]=[...group,id];joined++;}
      });
    }
    if(!joined)throw Error(`${partnerId} is in no routing list, so ${id} would join nothing`);
  }else throw Error('Unknown change');
  return next;
}

// Atomic write: the previous file is kept as <path>.bak-routing, then the new one is renamed into place.
export function writeConfig(path,config){
  if(existsSync(path))copyFileSync(path,path+'.bak-routing');
  const tmp=`${path}.tmp-${process.pid}`;
  writeFileSync(tmp,JSON.stringify(config,null,2)+'\n');
  renameSync(tmp,path);
}

export function parseRoutingArgs(rest){
  const [action,...a]=rest;
  if(action==='show'&&a.length<=2)return {action,owner:a[0]==='--owner'?a[1]:undefined};
  if(action==='set'&&a.length===3)return {action,function:a[0],workload:a[1],model:a[2]};
  if(action==='reset'&&a.length===2)return {action,function:a[0],workload:a[1]};
  if(action==='model'&&a.length===2&&['on','off'].includes(a[1]))return {action,model:a[0],on:a[1]==='on'};
  if(action==='peer'&&a.length===2)return {action,model:a[0],with:a[1]};
  if(action==='provider'&&a.length===2&&['owner-only','automatic'].includes(a[1]))return {action,provider:a[0],ownerOnly:a[1]==='owner-only'};
  throw Error('Usage: routing <config> show | set <function> <workload> <model> | reset <function> <workload> | model <model> on|off | provider <provider> owner-only|automatic | peer <new-model> <existing-model>');
}
