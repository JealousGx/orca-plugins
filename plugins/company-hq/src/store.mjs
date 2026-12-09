import {mkdirSync,readFileSync,writeFileSync,renameSync,rmSync,existsSync,openSync,closeSync,fsyncSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {validateOutcome,observations} from './learning.mjs';
import {sameRepository} from './repo-lock.mjs';

export const validEmployeeId = id => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(id) && !['__proto__','constructor','prototype'].includes(id);
export const employeeCap = (limits,id) => Object.hasOwn(limits.employeeCallsById ?? {},id) ? limits.employeeCallsById[id] : (limits.employeeCalls ?? limits.calls);

// For writers that run alongside others (pick, benchmark): wait briefly for the ledger lock, never steal it.
export async function whenUnlocked(write,{attempts=40,delayMs=100}={}){
  for(let i=1;;i++){
    try{return write();}
    catch(e){if(i>=attempts||!e.message.startsWith('Ledger lock '))throw e;}
    await new Promise(resolve=>setTimeout(resolve,delayMs));
  }
}

export class Store {
  // providers: the configuration's provider IDs; a per-provider call allocation may name any of them.
  constructor(path,limits,{providers=[]}={}) {
    if(typeof path!=='string'||!path||!limits||
      !['micros','calls','taskCalls','messagesPerTask'].every(k=>Number.isSafeInteger(limits[k])&&limits[k]>=0)||
      (limits.employeeCalls!==undefined&&(!Number.isSafeInteger(limits.employeeCalls)||limits.employeeCalls<0)))
      throw Error('Invalid ledger configuration');
    if(limits.providerCalls!==undefined&&(
      !limits.providerCalls||typeof limits.providerCalls!=='object'||Array.isArray(limits.providerCalls)||
      Object.entries(limits.providerCalls).some(([k,v])=>!['codex','claude','antigravity',...providers].includes(k)||!Number.isSafeInteger(v)||v<0)))
      throw Error('Invalid provider allocation');
    if(limits.employeeCallsById!==undefined&&(
      !limits.employeeCallsById||typeof limits.employeeCallsById!=='object'||Array.isArray(limits.employeeCallsById)||
      Object.entries(limits.employeeCallsById).some(([k,v])=>!validEmployeeId(k)||!Number.isSafeInteger(v)||v<0)))
      throw Error('Invalid employee allocation');
    this.path=resolve(path);this.limits=limits;
  }
  snapshot() {return existsSync(this.path)?JSON.parse(readFileSync(this.path,'utf8')):{version:1,spent:0,calls:0,records:[],messages:[],quota:{}};}
  update(fn) {
    mkdirSync(dirname(this.path),{recursive:true,mode:0o700});
    const lock=this.path+'.lock';
    // Fail closed on contention or crash. No time-based lock stealing.
    try { mkdirSync(lock,{mode:0o700}); } catch(e) {
      if(e.code!=='EEXIST') throw e;
      let owner='unavailable';
      try { const x=JSON.parse(readFileSync(lock+'/owner.json','utf8')); owner=`pid ${x.pid}, hostname ${x.hostname}, startedAt ${x.startedAt}`; } catch {}
      throw Error(`Ledger lock ${lock} held by ${owner}; use node src/cli.mjs unlock <config> --confirmed`);
    }
    try {
      writeFileSync(lock+'/owner.json',JSON.stringify({pid:process.pid,hostname:hostname(),startedAt:new Date().toISOString()}),{mode:0o600});
      const state=this.snapshot(), result=fn(state);
      const tmp=this.path+'.'+randomUUID();
      const fd=openSync(tmp,'wx',0o600);
      try {writeFileSync(fd,JSON.stringify(state));fsyncSync(fd);} finally {closeSync(fd);}
      renameSync(tmp,this.path);
      const dir=openSync(dirname(this.path),'r');try{fsyncSync(dir);}finally{closeSync(dir);}
      return result;
    } finally {rmSync(lock,{recursive:true,force:true});}
  }
  reserve({id,taskId,modelId,micros,quota,kind='worker',employeeId='default',provider,learning,escalationReason,usageAtLaunch,source,pickFunction,pickOwner,pinnedBot,repoLock}) {
    if(![id,taskId,modelId,employeeId].every(v=>typeof v==='string'&&v.length>0&&v.length<256)||
      !Number.isSafeInteger(micros)||micros<0||
      !Number.isSafeInteger(quota)||quota<1) throw Error('Invalid reservation');
    return this.update(s=>{
      if(s.records.some(r=>r.id===id)) throw Error('Duplicate reservation; reconcile first');
      if(kind==='worker'&&s.records.some(r=>r.taskId===taskId&&r.kind==='worker'&&r.status!=='settled')) throw Error('Task has unresolved dispatch');
      const taskCalls=s.records.filter(r=>r.taskId===taskId).length;
      const employeeCalls=s.records.filter(r=>r.employeeId===employeeId).length;
      const used=s.records.filter(r=>r.modelId===modelId).length;
      if(s.spent+micros>this.limits.micros||s.calls>=this.limits.calls||taskCalls>=this.limits.taskCalls||employeeCalls>=employeeCap(this.limits,employeeId)||used>=quota) throw Error('Budget or quota exhausted');
      // Last line of defence for any caller (benchmark included): never start on an exhausted pool.
      if(kind==='worker'&&s.quota?.[provider]?.exhaustedUntil>Date.now())throw Error('Provider quota exhausted until '+new Date(s.quota[provider].exhaustedUntil).toISOString());
      if(kind==='worker'&&this.limits.providerCalls!==undefined){
        if(!provider)throw Error('Provider required for shared allocation');
        const cap=this.limits.providerCalls[provider];
        if(cap!==undefined&&(s.records.some(r=>r.kind==='worker'&&!r.provider)||s.records.filter(r=>r.kind==='worker'&&r.provider===provider).length>=cap))throw Error('Provider allocation exhausted or legacy records require rollover');
      }
      if(learning?.reason==='controlled exploration'){
        const history=[...(s.history??[]),...s.records].filter(r=>r.kind==='worker');
        if(!Number.isInteger(learning.exploreEvery)||learning.exploreEvery<2||history.some(r=>r.taskId===taskId)||(history.filter(r=>r.learning?.classKey===learning.classKey).length+1)%learning.exploreEvery!==0)throw Error('Exploration slot changed; replan before dispatch');
      }
      const record={id,taskId,modelId,employeeId,micros,kind,status:'reserved',at:new Date().toISOString(),...(provider?{provider}:{}),...(learning?{learning}:{}),...(escalationReason?{escalationReason}:{}),...(source?{source}:{})};
      if(pickFunction)record.pickFunction=pickFunction;
      if(pickOwner)record.pickOwner=pickOwner;
      if(pinnedBot)record.pinnedBot=pinnedBot;
      if(repoLock)record.repoLock=repoLock;
      if(usageAtLaunch)record.usageAtLaunch=usageAtLaunch;
      s.spent+=micros;s.calls++;s.records.push(record);return record;
    });
  }
  mark(id,status,dispatchId=null) {
    if(!['dispatched','unknown'].includes(status)) throw Error('Invalid transition');
    return this.update(s=>{const r=s.records.find(r=>r.id===id);if(!r||r.status!=='reserved')throw Error('Not reserved');r.status=status;r.dispatchId=dispatchId;return r;});
  }
  // unknown → dispatched, only after the operator has verified the launch in Orca.
  confirmDispatch(id,dispatchId){
    return this.update(s=>{const r=s.records.find(r=>r.id===id);if(!r||r.status!=='unknown'||typeof dispatchId!=='string'||!dispatchId||(r.dispatchId&&r.dispatchId!==dispatchId))throw Error('Invalid reconciliation');r.status='dispatched';r.dispatchId=dispatchId;r.reconciledAt=new Date().toISOString();return r;});
  }
  // A pick reservation learns its Orca task and dispatch only after the bot has started the worker.
  // `ran` is set when Orca ran a lower effort than the pick reserved: the record then takes that registry
  // entry's model, estimate, quota and learning identity, keeps the picked model and carries a note.
  // `branch` is the branch the worker's own workspace was on; collect credits only PRs opened on that branch.
  attach(id,{taskId,dispatchId,repo,branch,ran}){
    return this.update(s=>{
      const r=s.records.find(r=>r.id===id);
      if(!r||r.source!=='pick'||r.status!=='reserved'||![taskId,dispatchId].every(v=>typeof v==='string'&&v.length>0&&v.length<256))throw Error('Only an unattached pick reservation can be attached');
      if(branch!==undefined&&(typeof branch!=='string'||!branch||branch.length>255))throw Error('Invalid worker branch');
      if(s.records.some(x=>x.id!==id&&x.dispatchId===dispatchId))throw Error('Dispatch is already recorded');
      if(s.records.some(x=>x.id!==id&&x.kind==='worker'&&x.taskId===taskId&&x.status!=='settled'))throw Error('Task has unresolved dispatch');
      // Ledger entries from the lock era may carry a lock an operator cleared; keep them for manual reconciliation.
      if(r.repoLock?.clearedAt)throw Error('The repository lock for this pick was cleared; reconcile this pick manually');
      if(repo&&r.repoLock&&!sameRepository(r.repoLock,repo))throw Error('Worker workspace does not match the repository reserved by this pick');
      if(ran!==undefined&&(typeof ran.id!=='string'||!ran.id||!Number.isSafeInteger(ran.micros)||ran.micros<0||!Number.isSafeInteger(ran.quota)||typeof ran.identity!=='string'||typeof ran.note!=='string'))throw Error('Invalid ran model');
      if(repo&&!r.repoLock)r.repoLock=repo;
      if(branch!==undefined)r.branch=branch;
      if(ran!==undefined){
        // The budget follows the model that ran: the estimate moves by the same delta spent does.
        s.spent+=ran.micros-r.micros;
        r.pickedModelId=r.modelId;r.modelId=ran.id;r.micros=ran.micros;r.quota=ran.quota;r.effortNote=ran.note;
        if(r.learning)r.learning.identity=ran.identity;
      }
      r.taskId=taskId;r.dispatchId=dispatchId;r.status='dispatched';r.attachedAt=new Date().toISOString();return r;
    });
  }
  // Drop a pick that never started a worker, returning its call and estimate to the budget.
  release(id){
    return this.update(s=>{
      const i=s.records.findIndex(r=>r.id===id),r=s.records[i];
      if(!r||r.source!=='pick'||r.status!=='reserved')throw Error('Only an unattached pick reservation can be released');
      s.records.splice(i,1);s.spent-=r.micros;s.calls--;return {status:'released',id};
    });
  }
  // Cost per successful task is known only once all of a benchmark pair's runs have finished.
  setCostPerSuccess(ids,costPerSuccessMicros,costPerSuccessBasis){
    return this.update(s=>{
      for(const r of s.records)if(ids.includes(r.id)&&r.outcome)r.outcome=validateOutcome({...r.outcome,costPerSuccessMicros,costPerSuccessBasis});
    });
  }
  settle(id,actualMicros,outcome) {
    if(!Number.isSafeInteger(actualMicros)||actualMicros<0)throw Error('Invalid actual cost');
    return this.update(s=>{
      const r=s.records.find(r=>r.id===id);
      if(!r||r.status==='settled')throw Error('Invalid settlement');
      if(outcome!==undefined){
        if(r.kind!=='worker'||r.status!=='dispatched'||!r.learning)throw Error('Outcome requires a verified dispatched worker');
        r.outcome=validateOutcome(outcome);
      }
      s.spent+=actualMicros-r.micros;r.actualMicros=actualMicros;r.settledFrom=r.status;r.status='settled';return r;
    });
  }
  // Automatic settlement. Orca reports no billed usage, so the reserved estimate is kept and labelled.
  // A worker's own report is not a verified outcome and never feeds learning.
  settleReported(id,dispatchId,report,usageAtSettle){
    return this.update(s=>{
      const r=s.records.find(r=>r.id===id);
      if(!r||r.kind!=='worker'||r.status!=='dispatched'||typeof dispatchId!=='string'||r.dispatchId!==dispatchId||!['succeeded','failed'].includes(report?.outcome))throw Error('Invalid reported settlement');
      r.settledFrom=r.status;
      r.status='settled';
      r.actualMicros=r.micros;
      r.costBasis='estimate';
      r.report=report;
      r.settledAt=new Date().toISOString();
      if(usageAtSettle)r.usageAtSettle=usageAtSettle;
      return r;
    });
  }
  // Automatic settlement of a worker Orca failed after its agent stopped without worker_done. The report
  // comes from Orca, not the worker. No outcome is recorded: a missing report is not evidence of failure.
  settleUnreported(id,dispatchId,{lastFailure},usageAtSettle,evidenceNote){
    return this.update(s=>{
      const r=s.records.find(r=>r.id===id);
      if(!r||r.kind!=='worker'||r.status!=='dispatched'||typeof dispatchId!=='string'||r.dispatchId!==dispatchId)throw Error('Invalid unreported settlement');
      r.settledFrom=r.status;
      r.status='settled';
      r.actualMicros=r.micros;
      r.costBasis='estimate';
      r.report={outcome:'failed',source:'orca',subject:`Orca failed the dispatch (${lastFailure}) with no worker_done`,body:''};
      r.settledAt=new Date().toISOString();
      if(usageAtSettle)r.usageAtSettle=usageAtSettle;
      if(typeof evidenceNote==='string'&&evidenceNote)r.evidenceNote=evidenceNote.slice(0,1000);
      return r;
    });
  }
  // A trusted coordinator attaches its own verified outcome (merged PR, its own test run) to a settled
  // worker, once. Only records settled from a confirmed dispatch qualify; a worker's report never does.
  verify(id,outcome,verifiedBy){
    return this.update(s=>{const r=s.records.find(r=>r.id===id);
      if(!r||r.kind!=='worker'||r.status!=='settled'||r.settledFrom!=='dispatched'||!r.learning||typeof r.dispatchId!=='string')throw Error('Only a settled worker whose dispatch was confirmed can be verified');
      if(r.outcome)throw Error('Already verified');
      r.outcome=validateOutcome(outcome);r.verifiedAt=new Date().toISOString();if(verifiedBy)r.verifiedBy=verifiedBy;return r;});
  }
  rollover(){
    return this.update(s=>{
      if(s.records.some(r=>r.status!=='settled'))throw Error('Reconcile every reservation before rollover');
      // Keep verified learning evidence across manually confirmed accounting periods.
      const history=observations(s).slice(-2000).map(({id,taskId,kind,modelId,provider,learning,outcome,actualMicros,status,at,escalationReason,source})=>({id,taskId,kind,modelId,provider,learning,outcome,actualMicros,status,at,...(escalationReason?{escalationReason}:{}),...(source?{source}:{})}));
      s.history=history;s.spent=0;s.calls=0;s.records=[];
      // A rollover resets our counters, not the provider's quota: keep blocks that have not expired.
      s.quota=Object.fromEntries(Object.entries(s.quota??{}).filter(([,q])=>q?.exhaustedUntil>Date.now()||Object.values(q?.usage?.windows??{}).some(w=>w.resetsAt>Date.now())));
      return {status:'rolled over',historyCount:history.length};
    });
  }
}
