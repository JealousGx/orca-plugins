import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {applyRoutingChange,routingView} from '../src/routing.mjs';
import {route} from '../src/brain.mjs';

const model=(id,o={})=>({id,agent:'claude',modelId:'m-'+id,effort:'low',hostVerified:true,available:true,quota:9,costMicros:1,capabilities:['coding'],strength:3,contextTokens:9000,...o});
const config=()=>({statePath:'',limits:{micros:100,calls:50,taskCalls:9,messagesPerTask:2},profile:{employeeId:'e',effortCaps:{opus:'low'},allowedFunctions:['coding'],functions:{coding:['a','b','opus-high','off','api']},
  workloads:{coding:{routine:[['a'],['b']],complex:[['off'],['api']]}},minConfidence:.85,liveCapacity:false},
  registry:[model('a'),model('b'),model('opus-high',{modelId:'claude-opus-5-5',effort:'high',available:false}),model('off',{available:false}),model('api',{agent:'opencode'})]});
const task={id:'task_x',function:'coding',workload:'routine',minStrength:1,contextTokens:500};
const budget={micros:100,calls:5};

test('a saved choice changes the next route, and reset brings back the automatic choice',()=>{
  const c=config();
  assert.equal(route(task,c.profile,c.registry,budget).model.id,'a');
  const chosen=applyRoutingChange(c,{action:'set',function:'coding',workload:'routine',model:'b'});
  const r=route(task,chosen.profile,chosen.registry,budget);
  assert.equal(r.model.id,'b');assert.equal(r.reason,'owner choice');
  assert.equal(c.profile.choices,undefined,'the input config is not changed');
  const reset=applyRoutingChange(chosen,{action:'reset',function:'coding',workload:'routine'});
  assert.equal(reset.profile.choices,undefined);
  assert.equal(route(task,reset.profile,reset.registry,budget).model.id,'a');
});

test('a choice that cannot run falls back to the normal list and says why',()=>{
  const c=applyRoutingChange(config(),{action:'set',function:'coding',workload:'routine',model:'b'});
  c.registry[1].available=false;
  const r=route(task,c.profile,c.registry,budget);
  assert.equal(r.model.id,'a');assert.equal(r.ownerChoiceSkipped.modelId,'b');
});

test('changes that break a hard limit are refused in plain words',()=>{
  const c=config();
  const refuse=(change,re)=>assert.throws(()=>applyRoutingChange(c,change),re);
  refuse({action:'set',function:'coding',workload:'routine',model:'opus-high'},/switched off; turn it on first/);
  refuse({action:'set',function:'coding',workload:'routine',model:'off'},/switched off/);
  refuse({action:'set',function:'coding',workload:'nope',model:'a'},/not a workload/);
  refuse({action:'set',function:'research',workload:'routine',model:'a'},/not a kind of work/);
  refuse({action:'set',function:'coding',workload:'routine',model:'zzz'},/not a configured model/);
  const on=applyRoutingChange(c,{action:'model',model:'off',on:true});
  assert.equal(on.registry.find(m=>m.id==='off').available,true);
});

test('the view shows what each workload gets now and why one has none',()=>{
  const c=config();
  const v=routingView({profile:c.profile,registry:c.registry,state:{spent:0,calls:0,records:[],messages:[]},limits:c.limits});
  const [routine,complex]=v.functions[0].workloads;
  assert.equal(routine.now.id,'a');
  assert.equal(complex.now.id,'api');
  const off=complex.options.find(o=>o.id==='off');
  assert.equal(off.usable,false);assert.equal(off.why,'switched off');
  assert.equal(v.models.find(m=>m.id==='opus-high').canTurnOn,true);
});

test('the routing command writes atomically, keeps a backup and refuses bad changes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'brain-routing-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const c=config();c.statePath=join(dir,'ledger');
  const path=join(dir,'runtime.json');writeFileSync(path,JSON.stringify(c));
  const cli=(...a)=>spawnSync(process.execPath,['src/cli.mjs','routing',path,...a],{encoding:'utf8'});
  assert.equal(cli('set','coding','routine','b').status,0);
  assert.equal(JSON.parse(readFileSync(path,'utf8')).profile.choices.coding.routine,'b');
  assert.ok(existsSync(path+'.bak-routing'));
  const bad=cli('set','coding','routine','zzz');
  assert.notEqual(bad.status,0);assert.match(bad.stderr,/not a configured model/);
  assert.equal(JSON.parse(readFileSync(path,'utf8')).profile.choices.coding.routine,'b');
  const shown=JSON.parse(cli('show').stdout);
  assert.equal(shown.functions[0].workloads[0].now.id,'b');
  assert.equal(shown.functions[0].workloads[0].choice,'b');
});

test('the owner can choose Opus above its effort cap for one kind of work; automatic picks keep the cap',()=>{
  let c=config();
  c=applyRoutingChange(c,{action:'model',model:'opus-high',on:true});
  const complex={...task,workload:'complex'};
  // On, but not chosen: automatic picks still skip it, everywhere.
  c.profile.workloads.coding.routine=[['opus-high'],['a']];
  assert.equal(route(task,c.profile,c.registry,budget).model.id,'a');
  const v=routingView({profile:c.profile,registry:c.registry,state:{spent:0,calls:0,records:[],messages:[]},limits:c.limits});
  assert.equal(v.functions[0].workloads[0].options.find(o=>o.id==='opus-high').usable,true,'a choosable model is not greyed out');
  c=applyRoutingChange(c,{action:'set',function:'coding',workload:'complex',model:'opus-high'});
  const r=route(complex,c.profile,c.registry,budget);
  assert.equal(r.model.id,'opus-high');assert.equal(r.reason,'owner choice');
  // The choice is for complex only.
  assert.equal(route(task,c.profile,c.registry,budget).model.id,'a');
});

test('owner-only providers are skipped by automatic picks but reached by a choice or a pin',()=>{
  const c=config();
  c.registry.push(model('cx',{agent:'codex'}));
  c.profile.functions.coding.push('cx');
  c.profile.workloads.coding.routine=[['cx'],['a']];
  c.profile.ownerOnlyProviders=['codex'];
  const auto=route(task,c.profile,c.registry,budget);
  assert.equal(auto.model.id,'a');
  const only={...c.profile,workloads:{coding:{routine:[['cx']]}}};
  assert.equal(route(task,only,c.registry,budget).status,'blocked');
  const chosen=applyRoutingChange(c,{action:'set',function:'coding',workload:'routine',model:'cx'});
  assert.equal(route(task,chosen.profile,chosen.registry,budget).model.id,'cx');
  assert.equal(route(task,{...only,pin:{bot:'AI Research',model:'cx'}},c.registry,budget).model.id,'cx');
  assert.throws(()=>route(task,{...c.profile,ownerOnlyProviders:['nope']},c.registry,budget),/owner-only/);
});

test('provider owner-only is saved by the routing command and undone by automatic',()=>{
  const c=config();c.registry.push(model('cx',{agent:'codex'}));
  const kept=applyRoutingChange(c,{action:'provider',provider:'codex',ownerOnly:true});
  assert.deepEqual(kept.profile.ownerOnlyProviders,['codex']);
  assert.equal(applyRoutingChange(kept,{action:'provider',provider:'codex',ownerOnly:false}).profile.ownerOnlyProviders,undefined);
  assert.throws(()=>applyRoutingChange(c,{action:'provider',provider:'nope',ownerOnly:true}),/not a provider/);
});

test('the view says when a workload has only models held for owner choices',()=>{
  const c=config();c.registry.push(model('cx',{agent:'codex'}));
  c.profile.functions.coding.push('cx');c.profile.workloads.coding.complex=[['cx']];c.profile.ownerOnlyProviders=['codex'];
  const v=routingView({profile:c.profile,registry:c.registry,state:{spent:0,calls:0,records:[],messages:[]},limits:c.limits});
  const complex=v.functions[0].workloads[1];
  assert.equal(complex.now,null);
  assert.match(complex.why,/only an owner choice can use cx \(codex is kept for the owner's own choices and pins\)/);
  assert.equal(complex.options.find(o=>o.id==='cx').usable,true);
});
