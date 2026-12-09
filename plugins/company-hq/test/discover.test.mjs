import test from 'node:test';
import assert from 'node:assert/strict';
import {readCatalog,reconcile,familyOf,PLACEHOLDER} from '../src/discover.mjs';
import {applyRoutingChange} from '../src/routing.mjs';
import {route} from '../src/brain.mjs';
import {providersOf,usageProvidersOf} from '../src/providers.mjs';
import {readCapacity} from '../src/capacity.mjs';
import {Store} from '../src/store.mjs';

const efforts=(...v)=>v.map(value=>({value,label:value}));
// A catalog shaped like Orca's `agent installed` and `agent models` answers on a real host.
const answers={
  'agent installed':{ok:true,result:{agents:[{id:'claude',name:'Claude'},{id:'codex',name:'Codex'},{id:'grok',name:'Grok'},{id:'opencode',name:'OpenCode'},{id:'devin',name:'Devin'}]}},
  claude:{ok:true,result:{models:[
    {id:'claude-opus-5-5',resolvedModel:'claude-opus-5-5',label:'Opus 5.5',efforts:efforts('low','medium','high')},
    {id:'claude-sonnet-5-5',resolvedModel:'claude-sonnet-5-5',label:'Sonnet 5.5',efforts:efforts('low','medium','high')},
    {id:'claude-sonnet-5',resolvedModel:'claude-sonnet-5',label:'Sonnet 5',efforts:efforts('low','high')},
    {id:'sonnet',resolvedModel:'claude-sonnet-5-5',label:'Sonnet',efforts:efforts('low','medium','high')},
  ]}},
  codex:{ok:true,result:{models:[{id:'gpt-6-luna',label:'GPT-6-Luna',efforts:efforts('low','medium','high')}]}},
  grok:{ok:true,result:{models:[{id:'grok-4.7',label:'Grok 4.7',efforts:[{value:'high'},{value:'default'}]},{id:'grok-mini',label:'Grok Mini',efforts:[]}]}},
  opencode:{ok:true,result:{models:[{id:'opencode/flint-40b-free',label:'OpenCode API / Flint 40B Free',efforts:efforts('low','high','default')}]}},
  devin:{ok:false,error:{code:'capability_unsupported',message:'Agent devin does not support --model at launch.'}},
};
const run=async args=>args[0]==='agent'&&args[1]==='installed'?answers['agent installed']:answers[args[3]];
const row=(id,agent,effort,o={})=>({id,agent,modelId:PLACEHOLDER,effort,hostVerified:false,available:true,quota:9,costMicros:1,capabilities:['coding'],strength:3,contextTokens:9000,...o});

test('a placeholder row family and version come from its ID',()=>{
  assert.deepEqual(familyOf({id:'opus-5.5-low',effort:'low'}),{name:'opus',version:'5.5'});
  assert.deepEqual(familyOf({id:'luna-high',effort:'high'}),{name:'luna',version:null});
  assert.equal(familyOf({id:'weird id!'}),null);
});

test('the catalog read keeps an agent that cannot take a model, with its reason',async()=>{
  const c=await readCatalog({run});
  assert.deepEqual(c.agents.map(a=>a.id),['claude','codex','grok','opencode','devin']);
  assert.equal(c.catalogs.devin.code,'capability_unsupported');
  assert.equal(c.catalogs.grok.models.length,2);
});

test('placeholders are filled from the catalog, aliases are skipped and unknown families stay unchanged',async()=>{
  const registry=[row('opus-5.5-low','claude','low'),row('sonnet-high','claude','high'),row('luna-medium','codex','medium'),
    row('sol-high','codex','high'),row('opus-5.5-max','claude','max'),row('local','x','low',{local:true})];
  const {registry:next,report}=reconcile(registry,await readCatalog({run}));
  const get=id=>next.find(r=>r.id===id);
  assert.equal(get('opus-5.5-low').modelId,'claude-opus-5-5');
  assert.equal(get('sonnet-high').modelId,'claude-sonnet-5-5','the newest listed Sonnet, not the alias "sonnet"');
  assert.equal(get('luna-medium').modelId,'gpt-6-luna');
  assert.equal(get('luna-medium').hostVerified,true);
  assert.equal(get('luna-medium').available,true,'discovery never switches a model on or off');
  assert.equal(get('sol-high').modelId,PLACEHOLDER);
  assert.equal(get('opus-5.5-max').modelId,PLACEHOLDER,'an effort the model does not take is not filled');
  assert.deepEqual(report.unmatched.map(u=>u.id).sort(),['opus-5.5-max','sol-high']);
  assert.equal(get('local').modelId,PLACEHOLDER,'the local model is left to local detection');
  assert.equal(registry[0].modelId,PLACEHOLDER,'the input registry is not changed');
});

test('a new provider gets switched-off rows; known providers only list their extra models unless all is asked',async()=>{
  const catalog=await readCatalog({run});
  const {registry:next,report}=reconcile([row('sonnet-high','claude','high')],catalog);
  const added=next.filter(r=>r.discovered);
  assert.deepEqual(added.map(r=>r.id),['codex-gpt-6-luna-low','codex-gpt-6-luna-medium','codex-gpt-6-luna-high','grok-4.7-high','grok-mini','opencode-flint-40b-free']);
  for(const r of added){assert.equal(r.available,false);assert.equal(r.hostVerified,true);assert.deepEqual(r.capabilities,[]);}
  assert.equal(next.find(r=>r.id==='grok-mini').effort,undefined,'a model with no efforts gets one row without an effort');
  assert.equal(next.find(r=>r.id==='opencode-flint-40b-free').effort,undefined,'OpenCode takes no effort at launch, whatever its catalog lists');
  assert.ok(report.skipped.some(s=>s.modelId==='claude-sonnet-5'),'an older Claude model is listed, not added');
  assert.deepEqual(report.noModels.map(x=>x.agent),['devin']);
  const everything=reconcile([row('sonnet-high','claude','high')],catalog,{all:true});
  assert.ok(everything.registry.some(r=>r.modelId==='claude-sonnet-5'&&r.effort==='low'));
  assert.equal(everything.report.skipped.length,0);
});

test('existing real rows are verified against the catalog, and ones it does not list are reported, not changed',async()=>{
  const registry=[row('mine','codex','high',{modelId:'gpt-6-luna'}),row('gone','codex','high',{modelId:'gpt-1',hostVerified:true})];
  const {registry:next,report}=reconcile(registry,await readCatalog({run}));
  assert.equal(next[0].hostVerified,true);
  assert.deepEqual(report.verified.map(v=>v.id),['mine']);
  assert.deepEqual(report.missing.map(v=>v.id),['gone']);
  assert.equal(next[1].hostVerified,true,'the owner decides what to do with a model the catalog stopped listing');
});

test('rerunning discovery on its own result changes nothing',async()=>{
  const catalog=await readCatalog({run});
  const once=reconcile([row('sonnet-high','claude','high')],catalog).registry;
  const twice=reconcile(once,catalog);
  assert.deepEqual(twice.registry,once);
  assert.equal(twice.report.added.length+twice.report.filled.length+twice.report.verified.length,0);
});

test('a discovered provider is routable once peered and switched on',async()=>{
  const base={statePath:'',limits:{micros:100,calls:50,taskCalls:9,messagesPerTask:2},
    profile:{employeeId:'e',allowedFunctions:['coding'],functions:{coding:['a']},workloads:{coding:{routine:[['a'],['b']]}},minConfidence:.85,liveCapacity:false,excludedProviders:['claude']},
    registry:[row('a','claude','low',{modelId:'claude-sonnet-5-5',hostVerified:true})]};
  const {registry}=reconcile(base.registry,await readCatalog({run}));
  let c=applyRoutingChange({...base,registry},{action:'peer',model:'grok-4.7-high',with:'a'});
  assert.deepEqual(c.profile.functions.coding,['a','grok-4.7-high']);
  assert.deepEqual(c.profile.workloads.coding.routine,[['a','grok-4.7-high'],['b']]);
  assert.deepEqual(c.registry.find(r=>r.id==='grok-4.7-high').capabilities,['coding'],'takes its partner\'s work settings');
  const task={id:'task_x',function:'coding',workload:'routine',minStrength:1,contextTokens:500};
  assert.equal(route(task,c.profile,c.registry,{micros:100,calls:5}).status,'blocked','still switched off');
  c=applyRoutingChange(c,{action:'model',model:'grok-4.7-high',on:true});
  const r=route(task,c.profile,c.registry,{micros:100,calls:5});
  assert.equal(r.model.id,'grok-4.7-high','a provider outside the built-in four is excluded, reserved and routed like any other');
  assert.throws(()=>route(task,{...c.profile,excludedProviders:['nobody']},c.registry,{micros:100,calls:5}),/Invalid excluded providers/);
  assert.equal(route(task,{...c.profile,excludedProviders:['claude','grok']},c.registry,{micros:100,calls:5}).status,'blocked');
});

test('peer refuses unknown, unverified, self and unlisted partners',async()=>{
  const c={profile:{allowedFunctions:['coding'],functions:{coding:['a']},workloads:{coding:{routine:[['a']]}}},
    registry:[row('a','claude','low',{modelId:'x',hostVerified:true}),row('b','grok','high',{modelId:'y',hostVerified:true}),row('raw','grok','low'),row('loose','grok','low',{modelId:'z',hostVerified:true})]};
  assert.throws(()=>applyRoutingChange(c,{action:'peer',model:'nope',with:'a'}),/not a configured model/);
  assert.throws(()=>applyRoutingChange(c,{action:'peer',model:'raw',with:'a'}),/not set up on this machine/);
  assert.throws(()=>applyRoutingChange(c,{action:'peer',model:'a',with:'a'}),/its own peer/);
  assert.throws(()=>applyRoutingChange(c,{action:'peer',model:'b',with:'loose'}),/in no routing list/);
});

test('providers come from the registry, and usage counts for one only when Orca reports it',async()=>{
  const registry=[{agent:'grok'},{agent:'kimi'},{agent:'REPLACE_WITH_LOCAL_AGENT'}];
  assert.deepEqual(providersOf(registry).sort(),['antigravity','claude','codex','grok','kimi','opencode']);
  assert.deepEqual(usageProvidersOf(registry,{grok:{}}).sort(),['antigravity','claude','codex','grok']);
  const now=Date.now();
  const rateLimits={grok:{status:'ok',updatedAt:now,session:{usedPercent:40,windowMinutes:300,resetsAt:now+3600000}}};
  const capacity=await readCapacity(async()=>({result:{rateLimits}}),{capacityWindows:['session'],capacityReserve:{grok:0.1}},registry);
  assert.equal(capacity.grok,0.6);
  assert.equal(capacity.kimi,undefined,'no usage reported, so it stays neutral');
  await assert.rejects(readCapacity(async()=>({}),{capacityReserve:{nobody:0.1}},registry),/Invalid capacity reserve/);
  assert.doesNotThrow(()=>new Store('x',{micros:1,calls:1,taskCalls:1,messagesPerTask:1,providerCalls:{grok:3}},{providers:providersOf(registry)}));
  assert.throws(()=>new Store('x',{micros:1,calls:1,taskCalls:1,messagesPerTask:1,providerCalls:{grok:3}}),/Invalid provider allocation/);
});
