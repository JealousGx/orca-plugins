// Antigravity quota guard. Orca reports no Antigravity usage, so it is read from `agy -p /usage` (a quota
// read, no model call) and kept in the ledger beside any 429 seen. A block lasts until the reported reset.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {whenUnlocked} from './store.mjs';

const exec=promisify(execFile);
const PROVIDER='antigravity';
const WINDOWS={weekly:{label:/week/i,minutes:10080},session:{label:/session|hour/i,minutes:300},monthly:{label:/month/i,minutes:43200}};
// Used when a 429 gives no reset time and no usage window supplies one.
const DEFAULT_BLOCK_MS=24*60*60*1000;
export const USAGE_TTL_MS=15*60*1000;

// Tab-separated rows: group, "<window> Limit Remaining", "NN%", ISO reset. Only the Gemini pool is routed here.
export function parseAgyUsage(text){
  const windows={};
  for(const line of String(text).split('\n')){
    const [group,label,percent,reset]=line.split('\t').map(x=>x?.trim());
    const left=/^(\d+(?:\.\d+)?)%$/.exec(percent??'');
    if(!/gemini/i.test(group??'')||!left)continue;
    const name=Object.keys(WINDOWS).find(k=>WINDOWS[k].label.test(label??''));
    if(!name)continue;
    const usedPercent=100-Math.min(100,Number(left[1]));
    if(windows[name]&&windows[name].usedPercent>=usedPercent)continue;
    const resetsAt=Date.parse(reset??'');
    windows[name]={usedPercent,windowMinutes:WINDOWS[name].minutes,...(Number.isFinite(resetsAt)?{resetsAt}:{})};
  }
  return Object.keys(windows).length?windows:null;
}

export async function readAgyUsage(){
  const {stdout}=await exec('agy',['-p','/usage'],{cwd:tmpdir(),timeout:30000,maxBuffer:256*1024,shell:false});
  return stdout;
}

// A provider quota error in any text, with the reset time when it states one ("Resets in 94h37m50s").
export function quotaError(text,now=Date.now()){
  const s=String(text??'');
  if(!/RESOURCE_EXHAUSTED|ResourceExhausted|quota (reached|exceeded|exhausted)|\b429\b.*quota/i.test(s))return null;
  const m=/resets? in\s+((?:\d+d)?(?:\d+h)?(?:\d+m(?!s))?(?:\d+(?:\.\d+)?s)?)/i.exec(s);
  let ms=0;
  for(const [,n,unit] of (m?.[1]??'').matchAll(/(\d+(?:\.\d+)?)([dhms])/g))ms+=Number(n)*{d:86400000,h:3600000,m:60000,s:1000}[unit];
  return ms>0?{until:now+Math.ceil(ms)}:{};
}

// Why a provider is blocked by what the ledger knows, or null. The reserve applies to every reported
// window, whatever capacityWindows selects: a weekly-only pool must not slip past the owner's reserve.
export function quotaBlock(state,provider,reserve,now=Date.now()){
  const q=state?.quota?.[provider];
  if(!q)return null;
  const blocks=[];
  if(q.exhaustedUntil>now)blocks.push({until:q.exhaustedUntil,reason:'provider quota exhausted'});
  for(const [name,w] of Object.entries(q.usage?.windows??{})){
    const value=typeof reserve==='number'?reserve:reserve?.[provider];
    const threshold=(typeof value==='number'?value:value?.[name])??reserve?.default??0;
    const left=(100-w.usedPercent)/100;
    const until=w.resetsAt??q.usage.readAt+DEFAULT_BLOCK_MS;
    if(until>now&&left<=threshold)blocks.push({until,reason:left<=0?'provider quota exhausted':'provider at or below reserve'});
  }
  return blocks.sort((a,b)=>b.until-a.until)[0]??null;
}

export async function recordExhausted(store,provider,{until,source}={},now=Date.now()){
  return whenUnlocked(()=>store.update(s=>{
    const q=(s.quota??={})[provider]??={};
    const known=Object.values(q.usage?.windows??{}).map(w=>w.resetsAt).filter(t=>t>now);
    const next=Number.isFinite(until)&&until>now?until:known.length?Math.max(...known):now+DEFAULT_BLOCK_MS;
    // A later observation never shortens a block.
    q.exhaustedUntil=Math.max(q.exhaustedUntil??0,next);
    q.exhaustedSource=String(source??'operator').slice(0,200);
    q.recordedAt=new Date(now).toISOString();
    return {provider,exhaustedUntil:new Date(q.exhaustedUntil).toISOString()};
  }));
}

// Record a 429 if the text carries one. Only Antigravity: Claude and Codex usage comes from Orca.
export async function noteQuotaError(store,provider,text,source){
  const hit=provider===PROVIDER?quotaError(text):null;
  return hit?recordExhausted(store,provider,{until:hit.until,source}):null;
}

// Add Antigravity usage to Orca's account list. Reads at most once per TTL and not at all while blocked.
// A failed read keeps the last stored figures.
export async function withAntigravityUsage(accounts,{store,reader=readAgyUsage,reserve,now=Date.now(),warn=console.error}){
  const given=accounts?.result?.rateLimits?.[PROVIDER];
  if(given&&given.status==='ok')return accounts;
  let q=store.snapshot().quota?.[PROVIDER];
  if(!quotaBlock({quota:{[PROVIDER]:q}},PROVIDER,reserve,now)&&!(now-q?.usage?.readAt<USAGE_TTL_MS)){
    let windows=null;
    try{windows=parseAgyUsage(await reader());}catch(e){await noteQuotaError(store,PROVIDER,String(e.message)+String(e.stderr??''),'usage read');}
    if(windows)await whenUnlocked(()=>store.update(s=>{((s.quota??={})[PROVIDER]??={}).usage={readAt:now,windows};}));
    q=store.snapshot().quota?.[PROVIDER];
  }
  // Never drain unnoticed: say so when routing has no current figure.
  if(!quotaBlock({quota:{[PROVIDER]:q}},PROVIDER,reserve,now)&&!(now-q?.usage?.readAt<USAGE_TTL_MS))warn('Antigravity usage could not be read (agy -p /usage); routing treats it as unknown');
  if(!q?.usage)return accounts;
  const usage={status:'ok',updatedAt:q.usage.readAt,...q.usage.windows};
  return {...accounts,result:{...accounts?.result,rateLimits:{...accounts?.result?.rateLimits,[PROVIDER]:usage}}};
}

// For `status`: what is known about the pool, and the Antigravity worker calls Bot Brain itself recorded.
export function quotaStatus(state,reserve,now=Date.now()){
  const q=state.quota?.[PROVIDER]??{},block=quotaBlock(state,PROVIDER,reserve,now);
  const calls=state.records.filter(r=>r.kind==='worker'&&r.provider===PROVIDER);
  return {[PROVIDER]:{
    blocked:block?{reason:block.reason,until:new Date(block.until).toISOString()}:false,
    brainCalls:calls.length,brainCallsLast7Days:calls.filter(r=>now-Date.parse(r.at)<7*86400000).length,
    usageReadAt:q.usage?new Date(q.usage.readAt).toISOString():null,
    usage:q.usage?.windows??null,
  }};
}
