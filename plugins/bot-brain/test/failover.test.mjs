import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {failover} from '../src/failover.mjs';

test('usage limit cools failed provider, selects route alternative, prints retry and records non-learning limit',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'brain-failover-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const limits={micros:1000,calls:5,taskCalls:3,messagesPerTask:5},store=new Store(join(dir,'ledger.json'),limits);
 const profile={allowedFunctions:['coding'],functions:{coding:['haiku','sonnet']},providerPreference:'claude',capacityReserve:0};
 const registry=[{id:'haiku',agent:'claude',modelId:'claude-haiku',available:true,quota:2,costMicros:1,capabilities:['coding'],strength:1,contextTokens:1000},{id:'sonnet',agent:'codex',modelId:'gpt-codex',available:true,quota:2,costMicros:2,capabilities:['coding'],strength:1,contextTokens:1000}];
 const failure={agent:'claude',failureKind:'usageLimitReached',resetsAt:new Date(Date.now()+60000).toISOString(),taskId:'task_abc',dispatchId:'ctx_abc'};
 const result=await failover({failure,profile,registry,budget:{micros:100,calls:3},store});
 assert.equal(result.provider,'codex');assert.equal(result.command,'orca orchestration worker-start --task task_abc --retry-of ctx_abc --agent codex --model gpt-codex');
 const s=store.snapshot();assert.equal(s.quota.claude.exhaustedUntil,Date.parse(failure.resetsAt));assert.equal(s.records[0].reason,'provider_limit');assert.equal(s.records[0].kind,'provider_limit');
});
