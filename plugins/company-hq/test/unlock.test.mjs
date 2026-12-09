import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir,hostname} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Store} from '../src/store.mjs';

test('ledger lock recovery fails closed',()=>{
 const dir=mkdtempSync(join(tmpdir(),'brain-lock-'));
 try {
  const statePath=join(dir,'ledger'), lock=statePath+'.lock', config=join(dir,'config');
  const limits={micros:10,calls:10,taskCalls:10,messagesPerTask:10};
  writeFileSync(config,JSON.stringify({statePath,limits}));
  const store=new Store(statePath,limits), run=(...args)=>spawnSync(process.execPath,['src/cli.mjs','unlock',config,...args],{encoding:'utf8'});
  store.update(()=>{}); assert.equal(existsSync(lock),false);
  mkdirSync(lock); const owner={pid:2147483647,hostname:hostname(),startedAt:'test-time'};
  writeFileSync(join(lock,'owner.json'),JSON.stringify(owner));
  assert.throws(()=>store.update(()=>{}),e=>e.message.includes(lock)&&e.message.includes('2147483647')&&e.message.includes(hostname())&&e.message.includes('test-time')&&e.message.includes('unlock'));
  assert.notEqual(run().status,0); assert.equal(run('--confirmed').status,0);
  mkdirSync(lock); writeFileSync(join(lock,'owner.json'),JSON.stringify({...owner,pid:process.pid}));
  assert.notEqual(run('--confirmed').status,0); rmSync(join(lock,'owner.json'));
  assert.notEqual(run('--confirmed').status,0); assert.equal(run('--confirmed','--force').status,0);
 } finally {rmSync(dir,{recursive:true,force:true});}
});
