import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {route} from '../src/brain.mjs';
import {launch,collect} from '../src/runtime.mjs';
import {parseAgyUsage,quotaError,quotaBlock,recordExhausted,withAntigravityUsage,quotaStatus,USAGE_TTL_MS} from '../src/quota.mjs';

const HOUR=3600000;
const reset=new Date(Date.now()+90*HOUR).toISOString().replace(/\.\d+Z$/,'Z');
const usage=left=>`Gemini Models\tWeekly Limit Remaining\t${left}%\t${reset}\nClaude and GPT models\tWeekly Limit Remaining\t100%\t${reset}\n`;
const message='transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 94h37m50s.: RESOURCE_EXHAUSTED (code 429)';
const model=(id,agent)=>({id,agent,modelId:id+'-host',hostVerified:true,available:true,quota:9,costMicros:1,capabilities:['coding'],strength:1,contextTokens:1000});
const registry=[model('gem','antigravity'),model('son','claude')];
const profile={employeeId:'e',allowedFunctions:['coding'],functions:{coding:['gem','son']},minConfidence:.85,capacityWindows:['session'],capacityReserve:{antigravity:.1}};
const task={id:'task_1',function:'coding',minStrength:1,contextTokens:1};
const budget={micros:100,calls:10};
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'brain-quota-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return new Store(join(dir,'ledger'),{micros:100,calls:10,taskCalls:5,messagesPerTask:1});}
const pick=store=>route(task,profile,registry,budget,null,store.snapshot()).model.id;

test('parses the Gemini pool only',()=>{
  assert.deepEqual(parseAgyUsage(usage(40)),{weekly:{usedPercent:60,windowMinutes:10080,resetsAt:Date.parse(reset)}});
  assert.equal(parseAgyUsage('Claude and GPT models\tWeekly Limit Remaining\t0%\t'+reset),null);
  assert.equal(parseAgyUsage('not logged in'),null);
});
test('reads the reset time from a 429 and ignores other errors',()=>{
  assert.deepEqual(quotaError(message,1000),{until:1000+(94*3600+37*60+50)*1000});
  assert.deepEqual(quotaError('RESOURCE_EXHAUSTED'),{});
  assert.equal(quotaError('HTTP 503: No capacity available'),null);
});
test('an empty pool is skipped even when capacityWindows leaves weekly out',async t=>{
  const store=fixture(t);
  assert.equal(pick(store),'gem');
  const accounts=await withAntigravityUsage({result:{rateLimits:{}}},{store,reader:async()=>usage(0),reserve:profile.capacityReserve});
  assert.equal(accounts.result.rateLimits.antigravity.weekly.usedPercent,100);
  assert.equal(pick(store),'son');
});
test('the owner reserve applies, and usage is cached rather than re-read',async t=>{
  const store=fixture(t);let reads=0;
  const read=(left,now)=>withAntigravityUsage({},{store,now,reader:async()=>{reads++;return usage(left);},reserve:profile.capacityReserve});
  const now=Date.now();
  await read(50,now);await read(5,now+1000);
  assert.equal(reads,1);assert.equal(pick(store),'gem');
  await read(10,now+USAGE_TTL_MS+1);
  assert.equal(reads,2);assert.equal(pick(store),'son');
  await read(90,now+2*USAGE_TTL_MS+2);
  assert.equal(reads,2,'no reads while blocked');
});
test('an unreadable pool warns',async t=>{
  const store=fixture(t),warnings=[];
  const accounts={result:{rateLimits:{}}};
  assert.equal(await withAntigravityUsage(accounts,{store,reader:async()=>{throw Error('no agy');},warn:w=>warnings.push(w)}),accounts);
  assert.match(warnings[0],/could not be read/);
});
test('a recorded 429 blocks until reset, defers waiting tasks and survives rollover',async t=>{
  const store=fixture(t),until=Date.now()+HOUR;
  await recordExhausted(store,'antigravity',{until});
  await recordExhausted(store,'antigravity',{until:until-1000});
  assert.equal(store.snapshot().quota.antigravity.exhaustedUntil,until);
  assert.equal(pick(store),'son');
  const deferred=route({...task,waitUntil:new Date(until+HOUR).toISOString()},profile,registry,budget,null,store.snapshot());
  assert.equal(deferred.status,'deferred');assert.equal(deferred.retryAt,new Date(until).toISOString());
  assert.throws(()=>store.reserve({id:'a',taskId:'task_1',modelId:'gem',micros:1,quota:9,provider:'antigravity'}),/quota exhausted/);
  store.rollover();
  assert.equal(pick(store),'son');
  assert.equal(quotaBlock(store.snapshot(),'antigravity',0,until+1),null);
  assert.equal(quotaStatus(store.snapshot(),0).antigravity.blocked.reason,'provider quota exhausted');
});
test('a 429 at launch blocks the provider',async t=>{
  const store=fixture(t);
  const runner=async args=>{if(args[0]==='status')return {};throw Error(message);};
  assert.equal((await launch({task,profile,registry,store,live:true,runner})).status,'unknown');
  assert.ok(store.snapshot().quota.antigravity.exhaustedUntil>Date.now()+94*HOUR);
});
test('collect records a failed worker 429 and ignores quota words elsewhere',async t=>{
  for(const [outcome,blocked] of [['failed',true],['succeeded',false]]){
    const store=fixture(t),status=outcome==='failed'?'failed':'completed';
    store.reserve({id:'a',taskId:'task_1',modelId:'gem',micros:1,quota:9,provider:'antigravity'});store.mark('a','dispatched','ctx_1');
    const runner=async args=>args[1]==='worker-show'?{result:{dispatch:{id:'ctx_1',taskId:'task_1',runId:'run_1',status},worker:{agentTerminalHandle:'h'}}}
      :{result:{tasks:[{id:'task_1',status,result:JSON.stringify({provenance:'worker_report',outcome,reportedBy:'h',messageId:'m',body:message})}]}};
    assert.equal((await collect({store,runner})).settled.length,1);
    assert.equal(Boolean(store.snapshot().quota.antigravity?.exhaustedUntil),blocked);
    assert.equal(quotaStatus(store.snapshot(),0).antigravity.brainCalls,1);
  }
});
