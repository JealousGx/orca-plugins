import test from 'node:test';
import assert from 'node:assert/strict';
import {cashLeft} from '../src/cash.mjs';
import {availableRegistry} from '../src/runtime.mjs';

const limits={cash:{opencode:{balanceMicros:10e6,asOf:'2026-12-02T00:00:00Z',reserveMicros:2e6}}};
const rec=(over)=>({kind:'worker',provider:'opencode',at:'2026-12-02T01:00:00Z',micros:2e6,...over});
const registry=[{id:'api-opus',agent:'opencode',costMicros:3e6,quota:500},{id:'sol',agent:'codex',costMicros:1e6,quota:500}];

test('credit left is the balance minus launches since it was set and the reserve',()=>{
  const state={records:[rec(),rec({actualMicros:1e6,micros:2e6}),rec({at:'2026-12-01T00:00:00Z'}),rec({provider:'codex'})]};
  const c=cashLeft(state,limits,'opencode');
  assert.equal(c.spentMicros,3e6);assert.equal(c.leftMicros,5e6);
  assert.equal(cashLeft(state,limits,'codex'),null);
});

test('a model that no longer fits the credit is switched off; other providers are untouched',()=>{
  const fits=availableRegistry(registry,{records:[rec()]},limits);
  assert.equal(fits[0].quota,500);
  const out=availableRegistry(registry,{records:[rec(),rec(),rec()]},limits);
  assert.equal(out[0].quota,0);assert.equal(out[1].quota,500);
  assert.equal(availableRegistry(registry,{records:[]},{}).every(m=>m.quota===500),true);
});
