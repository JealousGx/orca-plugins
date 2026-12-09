// Live plan headroom from Orca's own usage tracking (`orca account list --json` → result.rateLimits).
// Headroom is the tightest window after discounting long windows ahead of pace.
// Unknown, stale or errored providers are omitted, which the router treats as neutral.
import {USAGE_PROVIDERS,providersOf,usageProvidersOf} from './providers.mjs';
const PROVIDERS=USAGE_PROVIDERS;
const STALE_MS=60*60*1000;
const WINDOW_NAMES=['session','weekly','monthly'];
export function validateCapacityOptions(windows=WINDOW_NAMES,reserve,providers=PROVIDERS){
  if(!Array.isArray(windows)||!windows.length||windows.some(w=>!WINDOW_NAMES.includes(w)))throw Error('Invalid capacity windows');
  const number=v=>Number.isFinite(v)&&v>=0&&v<1;
  if(reserve===undefined)return;
  if(number(reserve))return;
  if(!reserve||typeof reserve!=='object'||Array.isArray(reserve))throw Error('Invalid capacity reserve');
  for(const [provider,value] of Object.entries(reserve)){
    if(![...PROVIDERS,...providers,'default'].includes(provider))throw Error('Invalid capacity reserve');
    if(number(value))continue;
    if(provider==='default'||!value||typeof value!=='object'||Array.isArray(value)||Object.entries(value).some(([k,v])=>!WINDOW_NAMES.includes(k)||!number(v)))throw Error('Invalid capacity reserve');
  }
}
export function capacityFromRateLimits(rateLimits,now=Date.now(),{pace=true,windows=WINDOW_NAMES,reserve,providers=PROVIDERS}={}){
  return capacityDetails(rateLimits,now,{pace,windows,reserve,providers}).values;
}

function capacityDetails(rateLimits,now,{pace,windows=WINDOW_NAMES,reserve,providers=PROVIDERS}){
  validateCapacityOptions(windows,reserve,providers);
  const values={},resets={};
  for(const provider of providers){
    const r=rateLimits?.[provider];
    if(!r||r.status!=='ok'||r.error)continue;
    if(Number.isFinite(r.updatedAt)&&now-r.updatedAt>STALE_MS)continue;
    // The weekly window always counts: a fresh session must not hide a spent week.
    const counted=[...new Set([...windows,'weekly'])].filter(k=>r[k]&&Number.isFinite(r[k].usedPercent));
    if(!counted.length)continue;
    // What is really left in each window; the reserve is a share of this, never of a paced figure.
    const real=counted.map(k=>{
      const {usedPercent,resetsAt}=r[k];
      return Number.isFinite(resetsAt)&&resetsAt<=now?1:(100-Math.min(100,Math.max(0,usedPercent)))/100;
    });
    // Pace only orders providers: a long window spent ahead of schedule counts for less.
    const headroom=counted.map((k,i)=>{
      const {resetsAt,windowMinutes}=r[k];
      const hasReset=Number.isFinite(resetsAt);
      if(hasReset&&resetsAt<=now)return 1;

      const left=real[i],used=1-left;
      if(!pace||!hasReset||!Number.isFinite(windowMinutes)||windowMinutes<1440)return left;

      const elapsed=Math.max(0,Math.min(1,1-(resetsAt-now)/(windowMinutes*60000)));
      return used>elapsed?left*Math.min(1,left/(1-elapsed)):left;
    });
    const thresholds=typeof reserve==='number' ? counted.map(()=>reserve) : typeof reserve==='object' && reserve!==null ? counted.map(k=>{
      const v=reserve[provider];
      return (typeof v==='number'?v:v?.[k]) ?? reserve.default ?? 0;
    }) : null;
    const tightest=headroom.indexOf(Math.min(...headroom));
    values[provider]=thresholds && real.some((h,i)=>h<=thresholds[i]) ? 0 : Math.round(headroom[tightest]*1000)/1000;
    // A provider returns only when every window inside its reserve has reset.
    const held=counted.filter((_,i)=>thresholds&&real[i]<=thresholds[i]);
    const ends=(held.length?held:[counted[tightest]]).map(k=>r[k].resetsAt);
    if(ends.every(Number.isFinite))resets[provider]=Math.max(...ends);
  }
  return {values,resets};
}
// What is really left in each reported window (no pace discount), per provider, for the per-run drain check.
// A run's measured drain in one window is compared with that same window; mixing windows overstates it.
export function windowHeadroom(rateLimits,now=Date.now(),providers=PROVIDERS){
  const out={};
  for(const provider of providers){
    const r=rateLimits?.[provider];
    if(!r||r.status!=='ok'||r.error)continue;
    if(Number.isFinite(r.updatedAt)&&now-r.updatedAt>STALE_MS)continue;
    const windows={};
    for(const k of WINDOW_NAMES){
      const w=r[k];
      if(!Number.isFinite(w?.usedPercent))continue;
      windows[k]=Number.isFinite(w.resetsAt)&&w.resetsAt<=now?1:(100-Math.min(100,Math.max(0,w.usedPercent)))/100;
    }
    if(Object.keys(windows).length)out[provider]=windows;
  }
  return out;
}
// Conservative merge: an operator value can only lower live headroom (0 still excludes a provider).
export function mergeCapacity(manual={},live={}){
  const out={...live};
  for(const [k,v] of Object.entries(manual??{}))out[k]=k in out?Math.min(out[k],v):v;
  return out;
}
// Providers with no live data get a conservative assumed headroom so they act as fallbacks
// rather than beating providers whose remaining capacity is known.
export function fillUnknown(capacity,value=0.25,providers=PROVIDERS){
  const v=Number.isFinite(value)&&value>=0&&value<=1?value:0.25;
  const out={...capacity};
  for(const p of providers)if(!(p in out))out[p]=v;
  return out;
}

// Build the reported and effective capacity even when the live read fails.
// registry: the configured models; a provider they name counts here when Orca reports its usage.
export async function readCapacity(read,profile,registry=[]){
  validateCapacityOptions(profile.capacityWindows,profile.capacityReserve,providersOf(registry));
  let live={values:{},resets:{}},error,providers=PROVIDERS;
  try{
    const rateLimits=(await read()).result?.rateLimits;
    providers=usageProvidersOf(registry,rateLimits);
    live=capacityDetails(rateLimits,Date.now(),{pace:profile.paceAware!==false,windows:profile.capacityWindows,reserve:typeof profile.capacityReserve==='object'?profile.capacityReserve:undefined,providers});
  }
  catch(e){error='Live usage unavailable: '+e.message;}
  const values=mergeCapacity(profile.providerCapacity,fillUnknown(live.values,profile.unknownCapacity,providers));
  return error?{...values,resets:live.resets,error}:{...values,resets:live.resets};
}
