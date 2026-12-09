import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capacityFromRateLimits,readCapacity} from '../src/capacity.mjs';

const minute=60_000;
const now=Date.parse('2026-11-28T07:44:00-05:00');

function usageSnapshot(at){
  return {
    claude:{
      status:'ok',
      updatedAt:at,
      session:{usedPercent:34,windowMinutes:300,resetsAt:at+16*minute},
      weekly:{usedPercent:66,windowMinutes:10080,resetsAt:at+6736*minute},
    },
    codex:{
      status:'ok',
      updatedAt:at,
      session:{usedPercent:84,windowMinutes:300,resetsAt:at+30*minute},
      weekly:{usedPercent:14,windowMinutes:10080,resetsAt:at+9561*minute},
    },
  };
}

test('weekly pacing changes the headroom leader once the Codex session resets',()=>{
  const rateLimits=usageSnapshot(now);
  assert.deepEqual(capacityFromRateLimits(rateLimits,now),{claude:0.173,codex:0.16});
  assert.deepEqual(capacityFromRateLimits(rateLimits,now+30*minute),{claude:0.174,codex:0.782});
});

test('pace opt-out uses the unused fraction of the tightest window',()=>{
  const rateLimits=usageSnapshot(now);
  assert.deepEqual(capacityFromRateLimits(rateLimits,now,{pace:false}),{claude:0.34,codex:0.16});
  assert.deepEqual(capacityFromRateLimits(rateLimits,now+30*minute,{pace:false}),{claude:0.34,codex:0.86});
});

test('a one-day window keeps its unused fraction at pace and discounts it ahead of pace',()=>{
  const claude={status:'ok',weekly:{usedPercent:25,windowMinutes:1440,resetsAt:now+1080*minute}};
  assert.deepEqual(capacityFromRateLimits({claude},now),{claude:0.75});
  assert.deepEqual(capacityFromRateLimits({claude},now-360*minute),{claude:0.563});
});

test('a five-hour session keeps its unused fraction even ahead of pace',()=>{
  const codex={status:'ok',session:{usedPercent:84,windowMinutes:300,resetsAt:now+150*minute}};
  assert.deepEqual(capacityFromRateLimits({codex},now),{codex:0.16});
});

test('a long window with no reset time keeps its unused fraction',()=>{
  const claude={status:'ok',monthly:{usedPercent:66,windowMinutes:43200}};
  assert.deepEqual(capacityFromRateLimits({claude},now),{claude:0.34});
});

test('readCapacity enables pacing by default and honors profile.paceAware false',async()=>{
  const rateLimits=usageSnapshot(Date.now());
  const read=async()=>({result:{rateLimits}});
  assert.deepEqual(await readCapacity(read,{}),{claude:0.173,codex:0.16,antigravity:0.25,
    resets:{claude:rateLimits.claude.weekly.resetsAt,codex:rateLimits.codex.session.resetsAt}});
  assert.deepEqual(await readCapacity(read,{paceAware:false}),{claude:0.34,codex:0.16,antigravity:0.25,
    resets:{claude:rateLimits.claude.weekly.resetsAt,codex:rateLimits.codex.session.resetsAt}});
});
