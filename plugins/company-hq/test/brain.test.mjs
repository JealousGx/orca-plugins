import test from 'node:test';
import assert from 'node:assert/strict';
import { route, dispatchArgs, placementArgs, admitMessage } from '../src/brain.mjs';
const p={allowedFunctions:['research'],functions:{research:['cheap','strong']},minConfidence:.85};
const r=[{id:'cheap',available:true,quota:2,costMicros:5,capabilities:['research'],strength:1,contextTokens:1000,local:true},{id:'strong',available:true,quota:2,costMicros:50,capabilities:['research'],strength:3,contextTokens:10000}];
const t={function:'research',minStrength:1,contextTokens:500}, b={micros:100,calls:3};
test('cheap preference',()=>assert.equal(route(t,p,r,b).model.id,'cheap'));
test('capability escalation',()=>assert.equal(route({...t,minStrength:3},p,r,b).model.id,'strong'));
test('budget overrides advice',()=>assert.equal(route(t,p,r,{micros:10,calls:3},{modelId:'strong',confidence:1}).model.id,'cheap'));
test('authority',()=>assert.equal(route({...t,function:'deploy'},p,r,b).status,'blocked'));
test('local only',()=>assert.equal(route({...t,localOnly:true},p,r,b,{modelId:'strong',confidence:1}).model.id,'cheap'));
test('quota',()=>assert.equal(route(t,p,[{...r[0],quota:0},r[1]],b).model.id,'strong'));
test('zero calls',()=>assert.equal(route(t,p,r,{...b,calls:0}).status,'blocked'));
test('confidence threshold',()=>assert.equal(route(t,p,r,b,{modelId:'strong',confidence:.5}).model.id,'cheap'));
test('valid advice',()=>assert.equal(route(t,p,r,b,{modelId:'strong',confidence:.95}).model.id,'strong'));
test('dispatch args',()=>assert.deepEqual(dispatchArgs('task_1',{agent:'claude',modelId:'verified',effort:'high'}),['orchestration','worker-start','--environment','local','--task','task_1','--worktree','current','--agent','claude','--model','verified','--effort','high','--json']));
test('placement: isolated worktree args are validated',()=>{
  const repo='id:44444444-4444-4444-8444-444444444444';
  assert.deepEqual(placementArgs({worktree:'new-top-level',repo,name:'brain-local-model'}),['--worktree','new-top-level','--repo',repo,'--name','brain-local-model']);
  assert.deepEqual(placementArgs({worktree:'new-child',name:'x1'}),['--worktree','new-child','--name','x1']);
  assert.deepEqual(placementArgs({worktree:'current'}),['--worktree','current']);
  for(const bad of [{worktree:'new-top-level',repo:'name:brain',name:'a'},{worktree:'new-top-level',repo,name:'Bad Name'},{worktree:'new-top-level',repo,name:'a; rm -rf'},{worktree:'path:/etc',name:'a'},{worktree:'new-child',repo,name:'a'},[],null])
    assert.throws(()=>placementArgs(bad));
  assert.deepEqual(dispatchArgs('task_1',{agent:'claude',modelId:'m',effort:'low'},{worktree:'new-top-level',repo,name:'w'}).slice(6,12),['--worktree','new-top-level','--repo',repo,'--name','w']);
});
test('missing ID',()=>assert.throws(()=>dispatchArgs('task_1',{agent:'claude'})));
test('message dedup and cap',()=>{const m={taskId:'1',sender:'a',recipient:'b',objective:'research'},a=admitMessage(m,new Set(),1);assert.equal(a.status,'accepted');assert.equal(admitMessage(m,new Set([a.hash]),1).status,'duplicate');assert.equal(admitMessage(m,new Set(),0).status,'blocked');});

const tierProfile={...p,functions:{research:['cheap','strong','claude-worker']},workloads:{research:{lookup:['cheap','claude-worker'],synthesis:['strong','claude-worker'],forbidden:['not-authorized']}},defaultWorkloads:{research:'lookup'}};
const tierRegistry=[{...r[0],agent:'codex',local:false},{...r[1],agent:'codex'},{...r[1],id:'claude-worker',agent:'claude'},{...r[1],id:'not-authorized',agent:'claude'}];
test('workload default and explicit tier narrow candidates',()=>{assert.equal(route(t,tierProfile,tierRegistry,b).model.id,'cheap');assert.equal(route({...t,workload:'synthesis'},tierProfile,tierRegistry,b).model.id,'strong');});
test('unknown or unauthorized workload fails closed',()=>{for(const workload of ['unknown','forbidden','constructor'])assert.equal(route({...t,workload},tierProfile,tierRegistry,b).status,'blocked');});
test('advice cannot escape workload',()=>assert.equal(route(t,tierProfile,tierRegistry,b,{modelId:'strong',confidence:1}).model.id,'cheap'));
test('provider preference and depleted provider fallback',()=>{const pref={...tierProfile,providerPreference:'claude'};assert.equal(route(t,pref,tierRegistry,b).model.id,'claude-worker');assert.equal(route(t,pref,tierRegistry.map(m=>m.agent==='claude'?{...m,quota:0}:m),b).model.id,'cheap');});
test('opencode preference and claude exhaustion fall back to configured opencode candidate',()=>{const op={...r[1],id:'open-worker',agent:'opencode',local:false};const reg=[{...tierRegistry[0],local:false},tierRegistry[2],op];const prof={...tierProfile,functions:{research:['cheap','claude-worker','open-worker']},workloads:{research:{lookup:['cheap','claude-worker','open-worker']}},providerPreference:'opencode'};assert.equal(route(t,prof,reg,b).model.id,'open-worker');assert.equal(route(t,prof,reg.map(m=>m.agent==='claude'?{...m,quota:0}:m),b).model.id,'open-worker');});
test('provider preference cannot override budget or local-only gate',()=>{const pref={...tierProfile,providerPreference:'claude'};assert.equal(route(t,pref,tierRegistry,{micros:10,calls:3}).model.id,'cheap');assert.equal(route({...t,localOnly:true},pref,tierRegistry,b).status,'blocked');});

test('strict example policy: hard work leads with non-premium models; big guns need a reason',async()=>{
  const {readFileSync}=await import('node:fs');
  const {profile,registry}=JSON.parse(readFileSync(new URL('../config/runtime.example.json',import.meta.url),'utf8'));
  const task={function:'planning',workload:'judgment',minStrength:4,contextTokens:500},budget={micros:100000,calls:3};
  const why='cross-repo design: routing contract between Corp and Brain';
  // No reason: Opus Low is skipped even though it is enabled.
  assert.equal(route(task,profile,registry,budget).model.id,'sol-high');
  // A stated reason unlocks Opus Low and is returned for the ledger.
  const x=route({...task,escalationReason:why},profile,registry,budget);
  assert.equal(x.model.id,'opus-5.5-low');assert.equal(x.escalationReason,why);
  assert.equal(route(task,profile,registry,budget).escalationReason,undefined);
  // Disabled big guns stay unavailable even with a reason.
  const noOpusLow=registry.map(m=>m.id==='opus-5.5-low'||m.id==='opus-5.5-medium'||m.agent==='codex'?{...m,quota:0}:m);
  // With no premium model enabled and Codex out, nothing qualifies (Sonnet is off by policy).
  assert.equal(route({...task,escalationReason:why},profile,noOpusLow,budget).status,'blocked');
  // Once the operator enables Fable, it is reachable only with a reason.
  const fableOn=noOpusLow.map(m=>m.id==='fable-5.2-low'?{...m,available:true}:m);
  assert.equal(route(task,profile,fableOn,budget).status,'blocked');
  assert.equal(route({...task,escalationReason:why},profile,fableOn,budget).model.id,'fable-5.2-low');
  // Blank or invalid reasons do not count.
  assert.equal(route({...task,escalationReason:'   '},profile,registry,budget).model.id,'sol-high');
  assert.throws(()=>route({...task,escalationReason:42},profile,registry,budget),/escalation/);
  assert.throws(()=>route({...task,escalationReason:'x'.repeat(501)},profile,registry,budget),/escalation/);
  // Advice cannot pull a premium model into routine work.
  assert.equal(route({...task,function:'coding',workload:'routine',minStrength:1},profile,registry,budget,{modelId:'opus-5.5-low',confidence:1}).model.id,'terra-medium');
  // Hard coding opens Opus Low, without a per-task reason; the workload is recorded.
  const rescue=route({...task,function:'coding',workload:'rescue'},profile,registry,budget);
  assert.equal(rescue.model.id,'opus-5.5-low');assert.equal(rescue.escalationReason,'premium workload: coding/rescue');
  assert.equal(route({...task,function:'coding',workload:'debugging'},profile,registry,budget).model.id,'opus-5.5-low');
  assert.equal(route({...task,function:'coding',workload:'complex'},profile,registry,budget).model.id,'opus-5.5-low');
  // With Opus Medium enabled by an operator, an effort cap keeps hard work off it.
  const medOn=registry.map(m=>m.id==='opus-5.5-medium'?{...m,available:true}:m);
  assert.equal(route({...task,function:'coding',workload:'complex',escalationReason:'hard'},{...profile,effortCaps:{opus:'low'},workloads:{...profile.workloads,coding:{...profile.workloads.coding,complex:[['opus-5.5-medium'],...profile.workloads.coding.complex]}}},medOn,budget).model.id,'opus-5.5-low');
  // When Claude is low, hard coding falls to the Codex/Gemini peers.
  assert.equal(route({...task,function:'coding',workload:'debugging'},{...profile,providerCapacity:{claude:.05,codex:.8}},registry,budget).model.id,'sol-medium');
  // Easy coding never reaches Opus.
  assert.equal(route({...task,function:'coding',workload:'routine',minStrength:3},profile,registry,budget).model.id,'terra-medium');
});
test('an effort cap offers Opus only at low effort, even with a stated reason',()=>{
  const opus=(id,fields)=>({id,agent:'claude',modelId:'claude-opus-5-5',available:true,premium:true,quota:5,costMicros:10,capabilities:['coding'],strength:5,contextTokens:1000,...fields});
  const prof={allowedFunctions:['coding'],functions:{coding:['opus-5.5-medium','opus-5.5-high','api-opus']},minConfidence:.85,effortCaps:{opus:'low'}};
  const task={function:'coding',minStrength:1,contextTokens:500,escalationReason:'cross-repo design'};
  const budget={micros:100,calls:3};
  const above=[opus('opus-5.5-medium',{effort:'medium'}),opus('opus-5.5-high',{effort:'high'}),opus('api-opus',{agent:'opencode',modelId:'anthropic/claude-opus-5-5'})];
  assert.equal(route(task,prof,above,budget).status,'blocked');
  const withLow={...prof,functions:{coding:[...prof.functions.coding,'opus-5.5-low']}};
  assert.equal(route(task,withLow,[...above,opus('opus-5.5-low',{effort:'low'})],budget).model.id,'opus-5.5-low');
  // With no cap configured, nothing is capped.
  assert.equal(route(task,{...prof,effortCaps:undefined},above,budget).status,'selected');
});

test('example config ships Opus above low disabled, Fable and Astra disabled, and never routes premium outside opened workloads without a reason',async()=>{
  const {readFileSync}=await import('node:fs');
  const {profile,registry}=JSON.parse(readFileSync(new URL('../config/runtime.example.json',import.meta.url),'utf8'));
  for(const m of registry)if(/^(fable|astra)-/.test(m.id)||(/^opus-/.test(m.id)&&m.effort!=='low')){assert.equal(m.premium,true,m.id);assert.equal(m.available,false,m.id);}
  // Even if an operator enabled every model, no workload may pick a premium model without a reason.
  const all=registry.map(m=>({...m,available:true}));
  for(const [fn,tiers] of Object.entries(profile.workloads))for(const workload of Object.keys(tiers))for(const minStrength of [1,3,5]){
    const r=route({function:fn,workload,minStrength,contextTokens:500},profile,all,{micros:1000000,calls:3});
    if(r.status==='selected'&&!(profile.premiumWorkloads[fn]??[]).includes(workload))assert.notEqual(r.model.premium,true,fn+'/'+workload+' picked '+r.model.id);
  }
});
test('example profiles agree and every candidate has a compatible registry entry',async()=>{
  const {readFileSync}=await import('node:fs');
  const {profile,registry}=JSON.parse(readFileSync(new URL('../config/runtime.example.json',import.meta.url),'utf8'));
  const brain=JSON.parse(readFileSync(new URL('../config/brain.example.json',import.meta.url),'utf8'));
  assert.deepEqual(brain.workloads,profile.workloads);
  assert.deepEqual(brain.functions,profile.functions);
  for(const [fn,tiers] of Object.entries(profile.workloads))for(const groups of Object.values(tiers))for(const id of groups.flat()){
    assert.ok(profile.functions[fn].includes(id));
    assert.ok(registry.some(m=>m.id===id&&m.capabilities.includes(fn)),fn+': '+id);
  }
});

test('Antigravity candidates are opt-in, workload bounded and quota-aware',async()=>{
  const {readFileSync}=await import('node:fs');
  const {profile,registry}=JSON.parse(readFileSync(new URL('../config/runtime.example.json',import.meta.url),'utf8'));
  const pref={...profile,providerPreference:'antigravity'},budget={micros:100000,calls:3};
  const routine={function:'coding',workload:'routine',minStrength:3,contextTokens:500};
  assert.equal(route(routine,pref,registry,budget).model.id,'terra-medium');
  const enabled=registry.map(m=>m.agent==='antigravity'?{...m,available:true}:m);
  assert.equal(route(routine,pref,enabled,budget).model.id,'hydrogen-medium');
  assert.equal(route({...routine,workload:'complex',minStrength:5},pref,enabled,budget).model.id,'neon-high');
  assert.equal(route({...routine,workload:'rescue',minStrength:5},pref,enabled,budget).model.id,'neon-high');
  assert.equal(route({...routine,workload:'rescue',minStrength:5},pref,enabled.map(m=>m.id==='neon-high'?{...m,quota:0}:m),budget).model.id,'neon-xhigh'); // rescue is an opened premium workload
  assert.equal(route({...routine,workload:'rescue',minStrength:5,escalationReason:'two failed attempts'},pref,enabled,budget).model.id,'neon-xhigh');
  assert.equal(route(routine,pref,enabled.map(m=>m.agent==='antigravity'?{...m,quota:0}:m),budget).model.id,'terra-medium');
  assert.equal(route(routine,pref,enabled,budget,{modelId:'neon-xhigh',confidence:1}).model.id,'hydrogen-medium');
  assert.equal(route({...routine,localOnly:true},pref,enabled,budget).status,'blocked');
});

test('live Orca usage becomes provider headroom (tightest window, resets, stale and errors ignored)',async()=>{
  const {capacityFromRateLimits,mergeCapacity}=await import('../src/capacity.mjs');
  const now=1_000_000_000_000,h=3600_000;
  const rl={claude:{status:'ok',error:null,updatedAt:now,session:{usedPercent:30,resetsAt:now+h},weekly:{usedPercent:65,resetsAt:now+99*h}},
    codex:{status:'ok',error:null,updatedAt:now,session:{usedPercent:82,resetsAt:now+h},weekly:{usedPercent:13,resetsAt:now+99*h}},
    antigravity:{status:'unavailable',error:'x'}};
  assert.deepEqual(capacityFromRateLimits(rl,now),{claude:.35,codex:.18});
  // After the session window resets, only the weekly window counts.
  const later=Object.fromEntries(Object.entries(rl).map(([k,v])=>[k,{...v,updatedAt:now+1.5*h}]));
  assert.deepEqual(capacityFromRateLimits(later,now+2*h),{claude:.35,codex:.87});
  assert.deepEqual(capacityFromRateLimits({claude:{...rl.claude,updatedAt:now-2*h}},now),{});
  assert.deepEqual(capacityFromRateLimits(undefined,now),{});
  assert.deepEqual(mergeCapacity({codex:0,claude:.9},{claude:.35,codex:.18}),{claude:.35,codex:0});
  const {fillUnknown}=await import('../src/capacity.mjs');
  assert.deepEqual(fillUnknown({claude:.35,codex:.18}),{claude:.35,codex:.18,antigravity:.25});
  assert.deepEqual(fillUnknown({},.5),{claude:.5,codex:.5,antigravity:.5});
});
test('no fixed provider default: peers are chosen by remaining plan headroom, with a reserve',async()=>{
  const {readFileSync}=await import('node:fs');
  const {profile,registry:exampleRegistry}=JSON.parse(readFileSync(new URL('../config/runtime.example.json',import.meta.url),'utf8'));
  profile.capacityReserve=0.1;
  // Equal costs, so remaining plan headroom alone decides between peers.
  const registry=exampleRegistry.map(m=>['terra-medium','haiku-xhigh','hydrogen-medium','sol-medium','opus-5.5-medium','neon-high'].includes(m.id)?{...m,costMicros:20000}:m);
  const budget={micros:100000,calls:3},routine={function:'coding',workload:'routine',minStrength:3,contextTokens:500};
  const pick=(cap,t=routine)=>route(t,{...profile,providerCapacity:cap},registry,budget).model.id;
  assert.equal(pick({claude:.35,codex:.18}),'haiku-xhigh');
  // A provider with unknown usage (filled at 0.25) is a fallback, not the winner.
  const live={claude:.35,codex:.18,antigravity:.25},enabled=registry.map(m=>m.agent==='antigravity'&&!m.premium?{...m,available:true}:m);
  assert.equal(route(routine,{...profile,providerCapacity:live},enabled,budget).model.id,'haiku-xhigh');
  assert.equal(route(routine,{...profile,providerCapacity:{...live,claude:.05}},enabled,budget).model.id,'hydrogen-medium');
  assert.equal(pick({claude:.20,codex:.80}),'terra-medium');
  // At or below the 10% reserve a provider is skipped, even when it is listed first.
  assert.equal(route(routine,{...profile,providerCapacity:{claude:.05,codex:.05}},registry,budget).status,'blocked');
  assert.equal(pick({claude:.05,codex:.5}),'terra-medium');
  // Hard work follows headroom too; Opus Low is Claude's hard-tier peer.
  assert.equal(pick({claude:.35,codex:.18},{...routine,workload:'debugging',minStrength:4}),'opus-5.5-low');
  assert.equal(pick({claude:.05,codex:.18},{...routine,workload:'debugging',minStrength:4}),'sol-medium');
  // Explicit operator preference still overrides headroom ordering.
  assert.equal(route(routine,{...profile,providerPreference:'codex',providerCapacity:{claude:.35,codex:.18}},registry,budget).model.id,'terra-medium');
  // Static (non-learning) mode uses the same tiers and headroom.
  assert.equal(route(routine,{...profile,learning:undefined,providerCapacity:{claude:.35,codex:.18}},registry,budget).model.id,'haiku-xhigh');
});
