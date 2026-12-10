// Provider and model discovery: asks Orca which agents are installed and which model IDs and efforts
// each accepts at launch, then reconciles the registry with that catalog. Nothing here guesses an ID:
// every model ID written comes from Orca's own catalog for that agent on this host.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {orcaCommand} from './runtime.mjs';
import {isProviderId} from './providers.mjs';

const exec=promisify(execFile);
export const PLACEHOLDER='REPLACE_WITH_HOST_ID';
// Efforts Bot Brain can pass through; Orca's 'default' and 'none' choices are not efforts to route on.
export const EFFORTS=Object.freeze(['minimal','low','medium','high','xhigh','max']);
// Agents whose launch takes a model but no effort (`orca orchestration worker-start --help`), even
// where their catalog lists efforts: one row per model, without an effort.
export const NO_LAUNCH_EFFORT=Object.freeze(['opencode','opencode2']);
// Settings a discovered row starts with: switched off, in no routing list, set up for no kind of work.
export const NEW_ROW=Object.freeze({available:false,quota:50,costMicros:0,capabilities:[],strength:1,contextTokens:8000});

// One Orca JSON call. The first model listing can open a discovery session, so it gets a long limit.
// Orca prints its JSON error on stdout even when it exits non-zero; that answer is kept, not thrown.
async function orcaJson(args){
  try{
    const {stdout}=await exec(orcaCommand(),args,{timeout:180000,maxBuffer:8*1024*1024,shell:false});
    return JSON.parse(stdout);
  }catch(e){
    try{return JSON.parse(e.stdout);}catch{throw Error(`orca ${args.slice(0,2).join(' ')} failed: ${e.message.split('\n')[0]}`);}
  }
}

// Reads the catalog: {agents:[{id,name}], catalogs:{<agent>:{models,fetchedAt}|{error}}}.
export async function readCatalog({run=orcaJson}={}){
  const installed=await run(['agent','installed','--json']);
  if(installed?.ok!==true||!Array.isArray(installed.result?.agents))throw Error('Orca did not list its installed agents');
  const agents=installed.result.agents.filter(a=>isProviderId(a?.id)).map(a=>({id:a.id,name:a.name??a.id}));
  const catalogs={};
  for(const {id} of agents){
    try{
      const answer=await run(['agent','models','--agent',id,'--json']);
      if(answer?.ok===true&&Array.isArray(answer.result?.models))catalogs[id]={models:answer.result.models,fetchedAt:answer.result.fetchedAt??null};
      else catalogs[id]={error:answer?.error?.message??'no model list',code:answer?.error?.code??null};
    }catch(e){catalogs[id]={error:e.message,code:null};}
  }
  return {agents,catalogs};
}

const words=text=>String(text??'').toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
// A catalog entry Orca lists under its own name; aliases (opus → claude-opus-5-5) are skipped.
const canonical=m=>typeof m?.id==='string'&&m.id&&(m.resolvedModel===undefined||m.resolvedModel===m.id);
const effortsOf=(agent,m)=>NO_LAUNCH_EFFORT.includes(agent)||!Array.isArray(m?.efforts)?[]:m.efforts.map(e=>e?.value).filter(v=>EFFORTS.includes(v));
// Whether a model takes this effort at launch: with no listed efforts, only a row without one fits.
const offers=(agent,m,effort)=>effort===undefined||effort===null?true:effortsOf(agent,m).includes(effort);
const key=(agent,modelId,effort)=>`${agent}\u0000${modelId}\u0000${effort??''}`;

// A placeholder row's family and version from its ID: "opus-5.5-low" → opus, 5.5; "luna-high" → luna.
export function familyOf(row){
  let id=String(row.id??'').toLowerCase();
  if(row.effort&&id.endsWith('-'+row.effort))id=id.slice(0,-row.effort.length-1);
  const match=/^([a-z]+)(?:-(\d+(?:\.\d+)*))?$/.exec(id);
  return match?{name:match[1],version:match[2]??null}:null;
}

// The catalog model a placeholder row stands for: the first canonical model (Orca lists newest first)
// whose label or ID names the family, and the exact version when the row gives one.
function matchFamily(row,models){
  const fam=familyOf(row);
  if(!fam)return null;
  return models.find(m=>{
    if(!canonical(m))return false;
    const w=new Set([...words(m.label),...words(m.id)]);
    if(!w.has(fam.name))return false;
    return fam.version===null||w.has(fam.version)||words(m.id).join('-').includes(fam.name+'-'+fam.version.replace(/\./g,'-'));
  })??null;
}

const slug=s=>String(s).toLowerCase().replace(/[^a-z0-9.]+/g,'-').replace(/^-+|-+$/g,'');
// A readable, unique row ID: agent, model and effort, without repeating the agent.
function rowId(agent,modelId,effort,taken){
  let model=slug(modelId.startsWith(agent+'/')?modelId.slice(agent.length+1):modelId);
  if(!model.startsWith(agent))model=agent+'-'+model;
  const base=effort?`${model}-${effort}`:model;
  let id=base,n=2;
  while(taken.has(id))id=`${base}-${n++}`;
  taken.add(id);
  return id;
}

// Reconciles the registry with the catalog. Returns the new registry and what changed:
//  filled     placeholder rows given a real model ID from the catalog
//  verified   rows whose model and effort the catalog lists, now marked host-verified
//  missing    rows the catalog does not list (left unchanged: the owner decides)
//  unmatched  placeholder rows no catalog model fits (left unchanged)
//  added      new rows for catalog models no row covers, switched off
//  skipped    catalog models of already-configured providers not added (use all to add them)
//  noModels   installed agents whose model Orca cannot set at launch, with Orca's reason
export function reconcile(registry,{agents,catalogs},{all=false}={}){
  const next=structuredClone(registry);
  const report={filled:[],verified:[],missing:[],unmatched:[],added:[],skipped:[],noModels:[]};
  const covered=new Set(next.filter(r=>typeof r.modelId==='string'&&r.modelId!==PLACEHOLDER).map(r=>key(r.agent,r.modelId,r.effort)));
  const configured=new Set(next.map(r=>r.agent));
  for(const row of next){
    if(row.local===true||row.launchModel===false)continue; // that agent runs the model set in its own settings
    const cat=catalogs[row.agent];
    if(!cat?.models)continue;
    const placeholder=typeof row.modelId!=='string'||!row.modelId.trim()||row.modelId===PLACEHOLDER;
    if(placeholder){
      const m=matchFamily(row,cat.models);
      const why=!m?'no model on this host matches '+row.id:!offers(row.agent,m,row.effort)?`${m.id} does not take effort ${row.effort}`:covered.has(key(row.agent,m.id,row.effort))?`another row already uses ${m.id}${row.effort?' at '+row.effort:''}`:null;
      if(why){report.unmatched.push({id:row.id,agent:row.agent,reason:why});continue;}
      row.modelId=m.id;row.hostVerified=true;
      covered.add(key(row.agent,m.id,row.effort));
      report.filled.push({id:row.id,agent:row.agent,modelId:m.id,effort:row.effort??null});
      continue;
    }
    const m=cat.models.find(x=>x.id===row.modelId);
    if(m&&offers(row.agent,m,row.effort)){
      if(row.hostVerified!==true){row.hostVerified=true;report.verified.push({id:row.id,agent:row.agent,modelId:row.modelId,effort:row.effort??null});}
    }else report.missing.push({id:row.id,agent:row.agent,modelId:row.modelId,effort:row.effort??null,reason:m?`effort ${row.effort} not offered`:'model not in the catalog'});
  }
  const taken=new Set(next.map(r=>r.id));
  for(const {id:agent,name} of agents){
    const cat=catalogs[agent];
    if(!cat?.models){report.noModels.push({agent,name,reason:cat?.error??'no model list'});continue;}
    for(const m of cat.models.filter(canonical)){
      const efforts=effortsOf(agent,m);
      for(const effort of efforts.length?efforts:[undefined]){
        if(covered.has(key(agent,m.id,effort)))continue;
        if(configured.has(agent)&&!all){report.skipped.push({agent,modelId:m.id,effort:effort??null});continue;}
        const row={id:rowId(agent,m.id,effort,taken),agent,modelId:m.id,...(effort?{effort}:{}),label:m.label??m.id,hostVerified:true,discovered:true,...structuredClone(NEW_ROW)};
        next.push(row);covered.add(key(agent,m.id,effort));
        report.added.push({id:row.id,agent,modelId:m.id,effort:effort??null});
      }
    }
  }
  return {registry:next,report};
}

// Plain-words summary for the command line.
export function summarize(report,{written}){
  const byAgent=list=>Object.entries(list.reduce((o,x)=>((o[x.agent]??=[]).push(x),o),{})).map(([a,xs])=>`${a}: ${xs.length}`).join(', ')||'none';
  return {
    saved:written,
    filled:report.filled.length,verified:report.verified.length,added:report.added.length,
    missing:report.missing.length,unmatched:report.unmatched.length,skipped:report.skipped.length,
    addedByProvider:byAgent(report.added),skippedByProvider:byAgent(report.skipped),
    noModels:report.noModels.map(x=>`${x.agent}: ${x.reason}. It can still be used with a registry row that sets "launchModel": false`),
    next:report.added.length?'New rows are switched off and in no routing list. Make one a peer of an existing model with: routing <config> peer <new-id> <existing-id>':null,
  };
}
