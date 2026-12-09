// Optional trusted local Corp admission. This is a cooperative runtime guard, not a sandbox.
// The coordinator owns the durable order and task binding. Brain consumes it once.
import {createHash} from 'node:crypto';
import {readFileSync,lstatSync,openSync,writeFileSync,fsyncSync,closeSync,existsSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':plain(v)?'{'+Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
export const taskDigest=task=>createHash('sha256').update(canonical(task)).digest('hex');
const orderId=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
export function validateCorpAdmission(config){
  if(config===undefined)return;
  if(!plain(config)||Object.keys(config).length!==1||typeof config.stateDir!=='string'||!isAbsolute(config.stateDir))
    throw Error('Invalid corpAdmission; use one absolute trusted Corp stateDir');
}
function readAdmission(config,task,now){
  validateCorpAdmission(config);
  if(!orderId(task?.corpOrderId)||typeof task.employeeId!=='string'||!task.employeeId)
    throw Error('Managed Brain launch requires a keyed Corp order and explicit employee');
  const path=join(config.stateDir,task.corpOrderId+'.json');
  const marker=join(config.stateDir,'.brain-admitted-'+task.corpOrderId+'.json');
  let record;
  try{
    if(!lstatSync(config.stateDir).isDirectory()||!lstatSync(path).isFile())throw Error('Invalid path');
    record=JSON.parse(readFileSync(path,'utf8'));
  }catch{throw Error('Cannot read trusted Corp launch intent');}
  if(!plain(record)||record.stage!=='launching'||record.orderId!==task.corpOrderId||
    !plain(record.workIdentity)||record.assignee!==task.employeeId||
    typeof task.id!=='string'||!/^task_[A-Za-z0-9_-]+$/.test(task.id)||record.taskId!==task.id||
    typeof task.runId!=='string'||!/^run_[A-Za-z0-9_-]+$/.test(task.runId)||record.runId!==task.runId||
    record.brainTaskDigest!==taskDigest(task)||
    !Number.isFinite(Date.parse(record.deadline))||Date.parse(record.deadline)<=now)
    throw Error('Corp launch intent does not match the keyed task, employee, state or deadline');
  return {record,marker};
}
// Read-only preflight before CLI quota reads; launch consumes the same intent again.
export function checkCorpAdmission(config,task,now=Date.now()){
  if(config===undefined)return;
  const {marker}=readAdmission(config,task,now);
  if(existsSync(marker))throw Error('Corp launch intent already consumed; reconcile before issuing a new order');
}
// Atomic marker is outside the Brain ledger: multiple ledgers and rollover cannot reuse it.
// Keep even a partially written marker on error or crash; uncertainty must fail closed.
export function consumeCorpAdmission(config,task,now=Date.now()){
  if(config===undefined)return;
  const {record,marker}=readAdmission(config,task,now);
  let fd;
  try{fd=openSync(marker,'wx',0o600);}
  catch(e){if(e.code==='EEXIST')throw Error('Corp launch intent already consumed; reconcile before issuing a new order');throw e;}
  try{
    writeFileSync(fd,JSON.stringify({version:1,orderId:record.orderId,taskId:task.id,employeeId:task.employeeId,brainTaskDigest:record.brainTaskDigest,consumedAt:new Date(now).toISOString()})+'\n');
    fsyncSync(fd);
  }finally{closeSync(fd);}
  const dir=openSync(config.stateDir,'r');try{fsyncSync(dir);}finally{closeSync(dir);}
  // Detect a concurrent change before use. A consumed intent is never reset by Brain.
  readAdmission(config,task,Date.now());
}
export function denyManagedAlternative(config,command){
  validateCorpAdmission(config);
  if(config!==undefined)throw Error('Managed Brain forbids '+command+'; request a Corp order instead');
}
