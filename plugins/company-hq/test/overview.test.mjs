import test from 'node:test';
import assert from 'node:assert/strict';
import {overview} from '../src/overview.mjs';

const rec=over=>({id:'r',taskId:'t1',modelId:'sol-medium',kind:'worker',source:'pick',status:'dispatched',at:'2026-12-01T10:00:00Z',provider:'codex',learning:{classKey:JSON.stringify(['coding','complex','x']),identity:JSON.stringify(['sol-medium','codex','gpt-6.2-sol','medium',null]),reason:'learned performance'},...over});
const config={limits:{micros:1e9,calls:100},registry:[{id:'sol-medium',modelId:'g',available:true,hostVerified:true},{id:'sol-low',modelId:'g',available:true,hostVerified:true},{id:'off',modelId:'g',available:false,hostVerified:true},{id:'x',modelId:'REPLACE_WITH_HOST_ID'}],profile:{workloads:{coding:{complex:[['off','sol-medium'],['sol-low']],tiny:[['off']]}}}};

test('overview: picks with reasons and results, usage, blocks and shortlists of models that are on',()=>{
  const ledger={spent:2e6,calls:3,quota:{antigravity:{exhaustedUntil:Date.parse('2026-12-05T00:00:00Z')}},records:[
    rec({id:'b',source:'benchmark',learning:{reason:'benchmark'}}),
    rec({id:'a',status:'settled',outcome:{success:true},actualMicros:0,usageAtLaunch:{weekly:{usedPercent:67,resetsAt:5}}}),
    rec({id:'c',taskId:'t2',status:'settled',outcome:{success:false},learning:{classKey:'[]',identity:'[]',reason:'cold-start preference'}}),
    rec({id:'d',taskId:'t3'})]};
  const o=overview({config,ledger,now:Date.parse('2026-12-02T00:00:00Z')});
  assert.match(o.headline,/only 2 checked jobs/);assert.equal(o.worked,1);assert.equal(o.failed,1);
  assert.equal(o.modelsOn,2);assert.equal(o.modelsKnown,3);
  assert.equal(o.realJobs,3);assert.equal(o.checkedJobs,2);
  assert.deepEqual(o.blocked.map(b=>b.provider),['antigravity']);
  assert.equal(o.usage.weeklyPercent,67);
  assert.deepEqual(o.picks.map(p=>p.taskId),['t3','t2','t1']);
  assert.equal(o.picks[1].result,'failed');assert.match(o.picks[1].why,/first model on the list/);
  assert.equal(o.picks[2].job,'coding · complex');
  assert.deepEqual(o.shortlists,[{fn:'coding',workload:'complex',steps:[['sol-medium'],['sol-low']]}]);
});

test('overview lists prepaid credit left',()=>{
  const cfg={...config,limits:{...config.limits,cash:{opencode:{balanceMicros:10e6,asOf:'2026-12-01T00:00:00Z',reserveMicros:1e6}}}};
  const o=overview({config:cfg,ledger:{records:[rec({provider:'opencode',micros:2e6})]}});
  assert.deepEqual(o.cash.map(c=>[c.provider,c.leftMicros]),[['opencode',7e6]]);
});

test('overview with no config or records',()=>{
  const o=overview({config:null,ledger:{records:[]}});
  assert.equal(o.configured,false);assert.deepEqual(o.picks,[]);assert.equal(o.usage,null);
});
