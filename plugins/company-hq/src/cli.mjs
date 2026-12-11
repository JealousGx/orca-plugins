import {readFileSync,rmSync,writeFileSync,renameSync} from 'node:fs';
import {isAbsolute,dirname,join} from 'node:path';
import {hostname} from 'node:os';
import {Store,whenUnlocked} from './store.mjs';
import {launch,pickStart,attachPick,effectiveEmployee,collect,verifyOutcome,broker,orca,reconcileLaunch,prSettleMs} from './runtime.mjs';
import {benchmarkCommand} from './benchmark.mjs';
import {observations,validatePriors} from './learning.mjs';
import {contextPacket,compressContext} from './context.mjs';
import {readHandoff,saveHandoff} from './handoffs.mjs';
import {memoryCommand} from './memory.mjs';
import {workCommand} from './work.mjs';
import {projectsCommand} from './projects.mjs';
import {decideCommand} from './decisions.mjs';
import {portCommand} from './ports.mjs';
import {readCapacity,windowHeadroom} from './capacity.mjs';
import {providersOf,usageProvidersOf} from './providers.mjs';
import {readCatalog,reconcile,summarize} from './discover.mjs';
import {withAntigravityUsage,recordExhausted,quotaStatus,quotaError} from './quota.mjs';
import {localModelStatus,applyLocalAvailability} from './local.mjs';
import {failover} from './failover.mjs';
import {launchFlags} from './brain.mjs';
import {assertPickNames} from './brain.mjs';
import {pinFor} from './pins.mjs';
import {routingView,usageView,applyRoutingChange,writeConfig,parseRoutingArgs} from './routing.mjs';
import {callingBot} from './shared.mjs';
import {readRegister,listEmployees,enrollInFile} from './org.mjs';
import {keygen,signMandate,verifyMandate,signRevocation,revokeMandate} from './mandates.mjs';
import {readMandates} from './company.mjs';
import {validateCorpAdmission,checkCorpAdmission,denyManagedAlternative} from './corp-admission.mjs';
const [command,...args]=process.argv.slice(2);
const [configPath,inputPath,...flags]=args;
const read=p=>JSON.parse(readFileSync(p,'utf8'));
function pickOptions(flags){
  const positional=[],options={record:!flags.includes('--no-record')};
  for(let i=0;i<flags.length;i++){
    const flag=flags[i];
    if(flag==='--repo'||flag==='--owner'){
      const key=flag.slice(2),value=flags[++i];
      if(!value?.trim()||value.startsWith('--')||options[key]!==undefined)throw Error(`${flag} requires one value`);
      options[key]=value;
    }else if(!flag.startsWith('--'))positional.push(flag);
  }
  return {...options,function:positional[0]??'coding'};
}
// collect <config> [--owner <bot-name> | --all]
function collectOptions(args){
  const options={all:false},rest=args.filter(a=>a!==undefined);
  for(let i=0;i<rest.length;i++){
    if(rest[i]==='--all'){options.all=true;continue;}
    if(rest[i]==='--owner'){
      const value=rest[++i];
      if(!value?.trim()||value.startsWith('--')||options.owner!==undefined)throw Error('--owner requires one value');
      options.owner=value;continue;
    }
    throw Error('Usage: collect <config> [--owner <bot-name> | --all]');
  }
  if(options.all&&options.owner!==undefined)throw Error('Use either --owner or --all, not both');
  return options;
}
// org and mandate commands read corp.json only for ownerPublicKey, personnelPath and stateDir (absolute paths).
// The key passphrase comes from the CORP_KEY_PASSPHRASE environment variable and is never a flag or output.
function corpSettings(path,needs){
  const corp=read(path),out={mandatesDir:join(dirname(path),'mandates')};
  for(const key of needs){
    if(typeof corp[key]!=='string'||!isAbsolute(corp[key]))throw Error(`${path}: ${key} must be an absolute path`);
    out[key]=corp[key];
  }
  return out;
}
function enrollFlags(flags){
  const names={'--manager':'manager','--kind':'kind','--department':'department','--role':'role'},input={};
  for(let i=0;i<flags.length;i++){
    const key=names[flags[i]],value=flags[++i];
    if(!key||!value?.trim()||value.startsWith('--')||input[key]!==undefined)throw Error('Usage: org enroll <corp.json> <id> <name> [--manager id] [--kind line|staff|advisor] [--department d] [--role r]');
    input[key]=value;
  }
  return input;
}
async function orgCommand(args){
  const [sub,corpPath,...rest]=args;
  if(sub==='list'&&corpPath&&!rest.length){
    const {personnelPath}=corpSettings(corpPath,['personnelPath']);
    return listEmployees(readRegister(personnelPath));
  }
  if(sub==='enroll'&&corpPath&&rest.length>=2){
    const [id,name,...flags]=rest,{personnelPath}=corpSettings(corpPath,['personnelPath']);
    return {status:'enrolled',employee:enrollInFile(personnelPath,{id,name,...enrollFlags(flags)},{create:false})};
  }
  throw Error('Usage: org list <corp.json> | org enroll <corp.json> <id> <name> [--manager id] [--kind line|staff|advisor] [--department d] [--role r]');
}
async function mandateCommand(args){
  const [sub,first,...rest]=args;
  if(sub==='keygen'&&first&&!rest.length)return {status:'created',...keygen(first)};
  if(sub==='list'&&first&&!rest.length){
    const c=corpSettings(first,['ownerPublicKey','stateDir']);
    const list=await readMandates({mandatesDir:c.mandatesDir,publicKey:c.ownerPublicKey,stateDir:c.stateDir});
    return list.map(({id,manager,signature,revoked,expiresAt})=>({id,manager,signature,revoked,expiresAt}));
  }
  const pem=()=>readFileSync(corpSettings(first,['ownerPublicKey']).ownerPublicKey,'utf8');
  if(sub==='verify'&&first&&rest.length===1){
    const m=verifyMandate(read(rest[0]),pem());
    return {id:m.id,manager:m.manager,signature:'signed',expiresAt:m.expiresAt};
  }
  if(sub==='sign'&&first&&rest.length===2){
    const [draftPath,keyPath]=rest,publicKey=pem();
    const envelope=signMandate(read(draftPath),keyPath);
    verifyMandate(envelope,publicKey);
    const out=draftPath.replace(/\.json$/,'')+'.signed.json';
    writeFileSync(out,JSON.stringify(envelope,null,2)+'\n',{flag:'wx',mode:0o600});
    return {status:'signed',id:envelope.mandate.id,file:out};
  }
  if(sub==='revoke'&&first&&rest.length===2){
    const [docPath,keyPath]=rest,c=corpSettings(first,['ownerPublicKey','stateDir']);
    const doc=revokeMandate(c.stateDir,signRevocation(read(docPath),keyPath),readFileSync(c.ownerPublicKey,'utf8'));
    return {status:'revoked',mandateId:doc.mandateId};
  }
  throw Error('Usage: mandate keygen <dir> | list <corp.json> | verify <corp.json> <signed.json> | sign <corp.json> <draft.json> <private.pem> | revoke <corp.json> <revocation.json> <private.pem>');
}
async function main() {
 if(command==='org') return orgCommand(args);
 if(command==='mandate') return mandateCommand(args);
 if(command==='memory') return memoryCommand(args);
 if(command==='work') return workCommand(args);
 if(command==='projects') return projectsCommand(args);
 if(command==='decide') return decideCommand(args);
 if(command==='port') return portCommand(args);
 const config=read(configPath);
 validateCorpAdmission(config.corpAdmission);
 validatePriors(config.registry,config.profile);
 // discover <config> [--all] [--write]: fill and add registry rows from Orca's agent and model catalog.
 if(command==='discover'){
   const opts=[inputPath,...flags].filter(a=>a!==undefined);
   if(opts.some(o=>!['--write','--all'].includes(o)))throw Error('Usage: discover <config> [--all] [--write]');
   const {registry,report}=reconcile(config.registry,await readCatalog(),{all:opts.includes('--all')});
   const write=opts.includes('--write');
   if(write)writeConfig(configPath,{...config,registry});
   return {...summarize(report,{written:write}),details:report};
 }
 const store=new Store(config.statePath,config.limits,{providers:providersOf(config.registry)});
 let result;
 // The profile with the pin for this pick: `names` say who it is for, and Orca says who is calling.
 // A pinned bot must never be mistaken for another, so a caller nobody can name is refused.
 const pinnedProfile=async names=>{
   const botPins=config.profile.botPins;
   if(botPins===undefined)return {...config.profile,pin:undefined};
   let caller;
   try{caller=await callingBot();}catch{
     if(!names.some(Boolean))throw Error('Orca cannot say which bot is calling, and bot pins are configured; name the bot with --owner <bot-name> and retry');
   }
   return {...config.profile,pin:pinFor(botPins,[caller?.id,caller?.name,...names])};
 };
 // Orca's account list, plus Antigravity usage when this config can route to it.
 const readAccounts=async()=>{
   const accounts=await orca(['account','list','--json']);
   if(!config.registry?.some(m=>m.agent==='antigravity'&&m.available===true))return accounts;
   return withAntigravityUsage(accounts,{store,reserve:config.profile.capacityReserve});
 };
  // The profile and registry as a pick sees them now: live plan headroom from Orca and a running local model.
 const liveRouting=async profile=>{
   let capacity=null,rateLimits;
   const excluded=profile.excludedProviders;
   if(excluded!==undefined&&(!Array.isArray(excluded)||excluded.some(p=>!providersOf(config.registry).includes(p))))throw Error('Invalid excluded providers');
   profile={...profile,excludedProviders:[...new Set([...(excluded??[]),...Object.entries(profile.providerCapacity??{}).filter(([,v])=>v===0).map(([p])=>p)])]};
   if(profile.liveCapacity!==false){
     capacity=await readCapacity(async()=>{
       const accounts=await readAccounts();
       rateLimits=accounts?.result?.rateLimits;
       return accounts;
     },profile,config.registry);
     const {error,resets,...values}=capacity;
     profile={...profile,providerCapacity:values,providerResets:resets,providerWindows:windowHeadroom(rateLimits,Date.now(),usageProvidersOf(config.registry,rateLimits))};
   }
   let registry=config.registry;
   if(config.profile.localDetection===true){
     let status={running:false};
     try{status=await localModelStatus();}catch{}
     registry=applyLocalAvailability(registry,status);
   }
   return {profile,registry,capacity,rateLimits};
 };
 if(command==='routing') {
   const change=parseRoutingArgs([inputPath,...flags].filter(a=>a!==undefined));
   if(change.action==='show'){
     const live=await liveRouting(await pinnedProfile([change.owner]));
     result={...routingView({profile:live.profile,registry:live.registry,state:store.snapshot(),limits:store.limits}),capacity:live.capacity,usage:usageView(live.rateLimits,live.capacity,live.profile.capacityReserve,usageProvidersOf(live.registry,live.rateLimits))};
   }else{
     writeConfig(configPath,applyRoutingChange(config,change));
     result={status:'saved',change};
   }
 } else if(command==='unlock') {
   const options=[inputPath,...flags];
   if(!options.includes('--confirmed'))throw Error('Unlock requires --confirmed');
   const lock=store.path+'.lock'; let owner;
   try {owner=JSON.parse(readFileSync(lock+'/owner.json','utf8'));} catch(e) {
     if(e.code!=='ENOENT')throw Error('Cannot read lock owner; refusing unlock');
     if(!options.includes('--force'))throw Error('Lock has no owner file; --force is required');
   }
   if(owner){
     if(owner.hostname!==hostname())throw Error(`Lock belongs to host ${owner.hostname}; refusing unlock`);
     if(!Number.isSafeInteger(owner.pid)||owner.pid<=0)throw Error('Invalid lock owner pid; refusing unlock');
     try {process.kill(owner.pid,0);throw Error(`Lock owner pid ${owner.pid} is alive; refusing unlock`);} catch(e){if(e.code!=='ESRCH')throw e;}
   }
   rmSync(lock,{recursive:true}); result={status:'unlocked',lock};
 } else if(command==='status') {
   const s=store.snapshot();result={spentMicros:s.spent,calls:s.calls,limits:config.limits,records:s.records,messageCount:s.messages.length,learningObservations:observations(s).length,quota:quotaStatus(s,config.profile.capacityReserve)};
 } else if(command==='cash') {
   // cash <config> <provider> <USD left> [reserve USD]: what is left on prepaid credit right now
   const usd=Number(flags[0]),reserve=flags[1]===undefined?5:Number(flags[1]);
   if(!/^[a-z]+$/.test(inputPath??'')||!Number.isFinite(usd)||usd<0||!Number.isFinite(reserve)||reserve<0)throw Error('Usage: cash <config> <provider> <USD left> [reserve USD]');
   config.limits.cash={...config.limits.cash,[inputPath]:{balanceMicros:Math.round(usd*1e6),asOf:new Date().toISOString(),reserveMicros:Math.round(reserve*1e6)}};
   writeFileSync(configPath+'.tmp',JSON.stringify(config,null,2)+'\n');renameSync(configPath+'.tmp',configPath);
   result={provider:inputPath,balanceUsd:usd,reserveUsd:reserve};
 } else if(command==='exhausted') {
   // exhausted <config> <provider> <ISO reset time | the provider's 429 message>
   const text=flags.join(' '),until=Date.parse(text),hit=quotaError(text);
   if(inputPath!=='antigravity'||!(until>Date.now()||hit))throw Error('Usage: exhausted <config> antigravity <future ISO reset time | 429 message>');
   result=await recordExhausted(store,inputPath,{until:hit?hit.until:until,source:'operator'});
 } else if(command==='failover') {
   denyManagedAlternative(config.corpAdmission,'failover');
   const failure=read(inputPath);
   const failed=store.snapshot().records.find(r=>r.dispatchId===failure?.dispatchId&&r.kind==='worker');
   let profile=await pinnedProfile([failure?.owner,failed?.pinnedBot,failed?.pickOwner,failed?.employeeId]);
   let rateLimits;
   const capacity=await readCapacity(async()=>{const a=await orca(['account','list','--json']);rateLimits=a?.result?.rateLimits;return a;},profile,config.registry);
   const {error,resets,...values}=capacity;
   profile={...profile,providerCapacity:values,providerResets:resets,providerWindows:windowHeadroom(rateLimits,Date.now(),usageProvidersOf(config.registry,rateLimits))};
   result=await failover({failure,profile,registry:config.registry,budget:{micros:config.limits.micros-store.snapshot().spent,calls:Math.max(1,config.limits.calls-store.snapshot().calls)},store});
   console.log(result.command);
 } else if(command==='doctor') {
   result={host:await orca(['status','--json']),local:await localModelStatus(),note:'Inspect installed orchestration skill and verify registry IDs before live launch'};
 } else if(command==='route'||command==='launch'||command==='pick') {
   if(command==='pick')denyManagedAlternative(config.corpAdmission,'pick');
   const options=command==='pick'?pickOptions(flags):undefined;
   const task=options?{id:'task_pick',function:options.function,workload:inputPath,minStrength:1,contextTokens:500}:read(inputPath);
   effectiveEmployee(task,config.profile);
   if(command==='launch'&&flags.includes('--live'))checkCorpAdmission(config.corpAdmission,task);
   if(command==='pick')assertPickNames(task,config.profile);
   let {profile,registry,capacity,rateLimits}=await liveRouting(await pinnedProfile([options?.owner,task.employeeId]));
   const live=command==='launch'&&flags.includes('--live');
   const jev={...config.jev,key:process.env.TYPESAFE_API_KEY};
   if(command==='pick'){
     const picked=await pickStart({task,profile,registry,store,rateLimits,...options,owner:options.owner??profile.employeeId,corpAdmission:config.corpAdmission});
     if(picked.status!=='selected')throw Error('No model: '+(picked.reason??picked.status));
     const m=picked.model;
     // stdout carries only the flags, so callers can substitute it into worker-start unchanged.
     console.log(launchFlags(m).join(' '));
     if(picked.reservationId)console.error(`Pick ${picked.reservationId} reserved. Save the worker-start --json receipt, then run: node src/cli.mjs attach ${configPath} ${picked.reservationId} --receipt <start.json> (or release ${configPath} ${picked.reservationId} if no worker started)`);
     process.exit(0);
   }
   const picked=await launch({task,profile,registry,store,rateLimits,live,jev,corpAdmission:config.corpAdmission});
   result={...picked,capacity};
 } else if(command==='attach') {
   const [dispatchOrFlag,receiptPath]=flags;
   const fromReceipt=dispatchOrFlag==='--receipt';
   if(flags.length!==(fromReceipt?2:1))throw Error('Usage: attach <config> <reservation-id> <dispatch-id> | --receipt <start.json>');
   const source=fromReceipt?{startReceipt:read(receiptPath)}:{dispatchId:dispatchOrFlag};
   result=await attachPick({store,registry:config.registry,id:inputPath,...source});
 } else if(command==='release') {result=await whenUnlocked(()=>store.release(inputPath));
 } else if(command==='benchmark') {
   // Block every benchmark invocation in managed mode (including aliases and fake scripts).
   // Use a separate owner-controlled test environment for benchmark work.
   denyManagedAlternative(config.corpAdmission,'benchmark');
   result=await benchmarkCommand({config,args:[inputPath,...flags].filter(a=>a!==undefined),readAccounts});
 } else if(command==='collect') {
   const options=collectOptions([inputPath,...flags]);
   const accounts=await readAccounts().catch(()=>undefined);
   // Without --owner, the configured employee is the caller, as it is for pick.
   result=await collect({store,rateLimits:accounts?.result?.rateLimits,all:options.all,owner:options.owner??config.profile?.employeeId,prSettleMs:prSettleMs(config)});
 } else if(command==='verify'){
   // verify <config> <dispatch-or-reservation-id> pass|fail [note...], or verify <config> <verification.json> --confirmed
   if(['pass','fail'].includes(flags[0])){
     const note=flags.slice(1).join(' ').trim();
     result=await verifyOutcome({store,input:{id:inputPath,success:flags[0]==='pass',evidenceRef:note||`coordinator verdict: ${flags[0]}`}});
   }else{
     if(flags.length===1&&flags[0]!=='--confirmed'||flags.length>1)throw Error('Usage: verify <config> <dispatch-id> pass|fail [note], or verify <config> <verification.json> --confirmed');
     if(!flags.includes('--confirmed'))throw Error('Check the work yourself (merged PR, your own test run) before recording a verified outcome');
     result=await verifyOutcome({store,input:read(inputPath)});
   }
 }
 else if(command==='message') result=broker(store,read(inputPath),config.limits.messagesPerTask);
 else if(command==='context'||command==='compress') {const x=read(inputPath);const packet=contextPacket(store.snapshot().messages,x.recipient,x.taskId);result=command==='compress'?await compressContext({store,packet,config:config.compression,employeeId:config.profile.employeeId}):packet;}
 else if(['handoff-save','handoff-read','report-save','report-read'].includes(command)){
   const kind=command.startsWith('handoff')?'note':'report',save=command.endsWith('-save');
   if(!inputPath||flags.length!==(save?1:0))throw Error(`Usage: ${command} <config> <reservation-id>${save?` <${kind}.json>`:''}`);
   const options={store,pickId:inputPath,kind};
   result=save?await saveHandoff({...options,input:read(flags[0])}):await readHandoff(options);
 }
 else if(command==='settle') {if(!flags.includes('--confirmed'))throw Error('Confirm actual usage and dispatch outcome first');const x=read(inputPath);result=store.settle(x.id,x.actualMicros,x.outcome);}
 else if(command==='reconcile') {if(!flags.includes('--confirmed'))throw Error('Confirm dispatch outcome first');result=await reconcileLaunch({store,registry:config.registry,id:inputPath});}
 else if(command==='rollover'){if(inputPath!=='--confirmed'||flags.length)throw Error('Confirm all reservations and provider reset before rollover');result=store.rollover();}
 else throw Error('Commands: org, mandate, decide, discover, pick, routing, failover, attach, release, handoff-save, handoff-read, report-save, report-read, memory, work, projects, port,benchmark, route, launch, collect, verify, status, doctor, message, context, compress, settle, reconcile, rollover, exhausted, unlock');
 return result;
}
try {console.log(JSON.stringify(await main(),null,2));}
catch(e){console.error(e.message);process.exitCode=1;}
