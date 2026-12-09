import {test} from 'node:test';
import assert from 'node:assert/strict';
import {capacityFromRateLimits,readCapacity} from '../src/capacity.mjs';

const limits={codex:{status:'ok',session:{usedPercent:81},weekly:{usedPercent:100}},claude:{status:'ok',session:{usedPercent:85}}};
test('count selected windows plus weekly and apply provider and window reserves',async()=>{
  assert.deepEqual(capacityFromRateLimits(limits,0,{windows:['session']}),{codex:0,claude:0.15});
  const reserve={codex:{session:0.2,weekly:0.1},claude:0.1};
  assert.deepEqual(capacityFromRateLimits(limits,0,{windows:['session'],reserve}),{codex:0,claude:0.15});
  assert.deepEqual(await readCapacity(async()=>({result:{rateLimits:limits}}),{capacityWindows:['session'],capacityReserve:reserve}),{codex:0,claude:0.15,antigravity:0.25,resets:{}});
});
test('missing reserve entries use default then zero',()=>{
  assert.deepEqual(capacityFromRateLimits(limits,0,{windows:['session'],reserve:{codex:{weekly:0.1},default:0.2}}),{codex:0,claude:0});
  assert.deepEqual(capacityFromRateLimits(limits,0,{windows:['session'],reserve:{codex:{weekly:0.1}}}),{codex:0,claude:0.15});
  assert.deepEqual(capacityFromRateLimits(limits,0,{windows:['session'],reserve:0.2}),{codex:0,claude:0});
});
test('invalid windows and reserve values throw even when live read fails',async()=>{
  for(const windows of [[],['daily'],null]) assert.throws(()=>capacityFromRateLimits({},0,{windows}),/Invalid capacity windows/);
  for(const reserve of [-1,1,NaN,null,{codex:{session:1}},{claude:'0.1'},{codex:{daily:0.1}}]) assert.throws(()=>capacityFromRateLimits({},0,{reserve}),/Invalid capacity reserve/);
  await assert.rejects(readCapacity(async()=>{throw Error('offline');},{capacityWindows:[]}),/Invalid capacity windows/);
});
test('a spent week holds the reserve despite a fresh session, until the weekly reset',async()=>{
  const later=Date.now()+3600000,week=later+86400000;
  const read=async()=>({result:{rateLimits:{
    claude:{status:'ok',session:{usedPercent:10,resetsAt:later},weekly:{usedPercent:97,resetsAt:week}},
    codex:{status:'ok',session:{usedPercent:100,resetsAt:later},weekly:{usedPercent:85,resetsAt:week}}}}});
  const c=await readCapacity(read,{capacityWindows:['session'],capacityReserve:{claude:0.1,codex:0.2}});
  assert.deepEqual([c.claude,c.codex,c.resets],[0,0,{claude:week,codex:week}]);
});

test('the reserve is held against what is really left, not the paced figure',async()=>{
  const {windowHeadroom}=await import('../src/capacity.mjs');
  const now=Date.parse('2026-12-08T05:00:00Z');
  // 89% of the week used with a quarter of it to go: 11% is left, paced to about 5%.
  const claude={status:'ok',updatedAt:now,session:{usedPercent:26,windowMinutes:300,resetsAt:now+3*3600000},
    weekly:{usedPercent:89,windowMinutes:10080,resetsAt:now+0.25*10080*60000}};
  assert.deepEqual(capacityFromRateLimits({claude},now),{claude:.048});
  assert.deepEqual(capacityFromRateLimits({claude},now,{reserve:{claude:.1}}),{claude:.048},'11% left is above a 10% reserve');
  assert.deepEqual(capacityFromRateLimits({claude},now,{reserve:{claude:.11}}),{claude:0});
  assert.deepEqual(windowHeadroom({claude},now),{claude:{session:.74,weekly:.11}});
  assert.deepEqual(windowHeadroom({claude:{...claude,status:'error'}},now),{});
});
