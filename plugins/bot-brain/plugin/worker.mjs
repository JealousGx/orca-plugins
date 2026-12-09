import {existsSync,readFileSync} from 'node:fs';
import {isAbsolute,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const defaultConfig=join(dirname(fileURLToPath(import.meta.url)),'..','config','runtime.local.json');
import {Store} from '../src/store.mjs';
import {overview} from '../src/overview.mjs';
import {hqActions} from '../src/hq.mjs';
async function configPathOf(orca){
  // Empty setting: use this checkout's config/runtime.local.json.
  const path=(await orca.settings.get('configPath'))||defaultConfig;
  if(typeof path!=='string'||!isAbsolute(path))return {error:'Set an absolute configPath in Bot Brain plugin settings.'};
  // First run: no configuration yet. Say how to set it up instead of showing a file error.
  if(!existsSync(path))return {error:'Not set up yet. Copy config/runtime.example.json to an absolute path, edit it, and set that path as "Brain configuration path" in Bot Brain plugin settings.'};
  return {path};
}
export default function activate(orca) {
  orca.panels.handle('brain.status',async()=>{
    const {path,error}=await configPathOf(orca);
    if(error)return {configured:false,message:error};
    let config;try{config=JSON.parse(readFileSync(path,'utf8'));}catch(e){return {configured:false,message:'Cannot read '+path+': '+e.message};}
    if(!isAbsolute(config.statePath))return {configured:false,message:'Use an absolute statePath in runtime.local.json.'};
    const state=new Store(config.statePath,config.limits).snapshot();
    // Show employee names from the Command Center personnel register when it exists.
    let names={};try{const reg=JSON.parse(readFileSync(join(process.env.HOME||'','.orca-command-center','state.json'),'utf8'));for(const [id,e] of Object.entries(reg.employees||{}))names[id]=e.name;}catch{}
    // Orca only accepts plain JSON: drop undefined fields.
    return JSON.parse(JSON.stringify({configured:true,overview:overview({config,ledger:state}),employeeId:config.profile.employeeId,functions:config.profile.functions,workloads:config.profile.workloads,live:config.registry.filter(m=>m.available===true&&m.hostVerified===true).map(m=>m.id),limits:config.limits,spent:state.spent,calls:state.calls,messages:state.messages.length,registry:config.registry.map(m=>({id:m.id,agent:m.agent,modelId:m.modelId,effort:m.effort,available:m.available,hostVerified:m.hostVerified,quota:m.quota,used:state.records.filter(r=>r.modelId===m.id).length,costMicros:m.costMicros})),records:state.records.slice(-50).reverse().map(({id,taskId,modelId,employeeId,micros,actualMicros,status,at,kind,outcome})=>({id,taskId,modelId,employeeId,employeeName:names[employeeId],micros,actualMicros,status,at,kind,verified:outcome?outcome.success:undefined}))}));
  });
  // Company HQ: the sidebar panel and the full-size editor share these. One set of actions per config path.
  let hq=null;
  const actions=async()=>{
    const {path,error}=await configPathOf(orca);
    if(error)throw Error(error);
    if(hq?.path!==path)hq={path,actions:hqActions({configPath:path})};
    return hq.actions;
  };
  const plain=value=>JSON.parse(JSON.stringify(value));
  const wrap=fn=>async input=>{try{return plain({ok:true,value:await fn(await actions(),input??{})});}catch(e){return {ok:false,error:e.message};}};
  orca.panels.handle('hq.company',wrap((a,input)=>a.company({fresh:input.fresh===true})));
  orca.panels.handle('hq.message',wrap((a,input)=>a.message(input)));
  orca.panels.handle('hq.assign',wrap((a,input)=>a.assign(input)));
  orca.panels.handle('hq.answer',wrap((a,input)=>a.answer(input)));
}
