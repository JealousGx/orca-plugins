import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {readCapacity} from '../src/capacity.mjs';

test('failed live read uses conservative unknown capacity and retains error', async()=>{
 const result=await readCapacity(async()=>{throw Error('offline');},{providerCapacity:{claude:0.8}});
 assert.deepEqual(result,{claude:0.25,codex:0.25,antigravity:0.25,resets:{},error:'Live usage unavailable: offline'});
});

test('reconcile requires confirmation',()=>{
 const dir=mkdtempSync(join(tmpdir(),'brain-reconcile-'));
 try{
  const config=join(dir,'config.json');
  const fixture=JSON.parse(readFileSync('config/runtime.example.json','utf8'));
  fixture.statePath=join(dir,'ledger.json');
  writeFileSync(config,JSON.stringify(fixture));
  const result=spawnSync(process.execPath,['src/cli.mjs','reconcile',config,'reservation-id'],{encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:'/nonexistent/orca'}});
  assert.equal(result.status,1);
  assert.match(result.stderr,/Confirm dispatch outcome first/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
