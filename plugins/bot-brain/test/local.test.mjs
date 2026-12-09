import test from 'node:test';
import assert from 'node:assert/strict';
import {localModelStatus,applyLocalAvailability} from '../src/local.mjs';

const registry=[
  {id:'local',local:true,modelId:'gemma4-32k:12b',available:false,hostVerified:false,quota:5},
  {id:'cloud',agent:'codex',modelId:'gemma4-32k:12b',available:false,hostVerified:true,quota:3},
];
const tags=(...names)=>async()=>({ok:true,json:async()=>({models:names.map(name=>({name}))})});

test('running with the model present makes local available',async()=>{
  const calls=[],fetcher=async(url,options)=>{calls.push([url,options.method]);return tags('gemma4-32k:12b')();};
  const status=await localModelStatus({fetcher});
  assert.deepEqual(status,{running:true,models:['gemma4-32k:12b']});
  assert.deepEqual(calls,[['http://127.0.0.1:11434/api/tags','GET']]);
  assert.deepEqual(applyLocalAvailability(registry,status)[0],{...registry[0],available:true});
});

test('running without the model leaves local unavailable',async()=>{
  const status=await localModelStatus({fetcher:tags('gemma3:4b')});
  assert.equal(status.running,true);
  const enabled=[{...registry[0],available:true}];
  assert.equal(applyLocalAvailability(enabled,status)[0].available,false);
});

test('a failing fetch reports not running',async()=>{
  const status=await localModelStatus({fetcher:async()=>{throw Error('ECONNREFUSED');}});
  assert.deepEqual(status,{running:false,error:'ECONNREFUSED'});
  assert.equal(applyLocalAvailability(registry,status)[0].available,false);
});

test('timeouts, HTTP errors and bad bodies report not running',async()=>{
  const hang=(url,{signal})=>new Promise((resolve,reject)=>{
    const keepAlive=setTimeout(resolve,5000);
    signal.addEventListener('abort',()=>{clearTimeout(keepAlive);reject(signal.reason);});
  });
  assert.deepEqual(await localModelStatus({fetcher:hang,timeoutMs:10}),{running:false,error:'Timed out'});
  assert.equal((await localModelStatus({fetcher:async()=>({ok:false,status:500})})).running,false);
  assert.equal((await localModelStatus({fetcher:async()=>({ok:true,json:async()=>({})})})).running,false);
});

test('loopback hosts are accepted',async()=>{
  for(const endpoint of ['http://localhost:11434','http://[::1]:11434/'])assert.equal((await localModelStatus({endpoint,fetcher:tags()})).running,true);
});

test('non-loopback endpoints throw without fetching',async()=>{
  const fetcher=()=>assert.fail('fetched');
  for(const endpoint of ['http://192.0.2.5:11434','http://example.com','http://127.0.0.1@example.com','http://localhost.example.com','file:///tmp/x','nonsense'])
    await assert.rejects(localModelStatus({endpoint,fetcher}),/loopback/);
});

test('non-local entries come back unchanged and the input is not mutated',()=>{
  const before=structuredClone(registry);
  const out=applyLocalAvailability(registry,{running:true,models:['gemma4-32k:12b']});
  assert.notEqual(out,registry);
  assert.deepEqual(out[1],before[1]);
  assert.deepEqual(registry,before);
});
