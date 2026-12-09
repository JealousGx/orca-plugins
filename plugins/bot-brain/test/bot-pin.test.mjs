import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
const BOT_ID='33333333-3333-4333-8333-333333333333';
const entry=(id,agent,modelId,effort,extra={})=>({id,agent,modelId,effort,hostVerified:true,available:true,quota:50,costMicros:1,capabilities:['research','planning'],strength:3,contextTokens:8000,...extra});
const luna=entry('luna-xhigh','codex','gpt-6-luna','xhigh',{capabilities:['research']});
const sol=entry('sol-medium','codex','gpt-6.2-sol','medium');
const haiku=entry('haiku-low','claude','claude-haiku','low');

// Runs the real CLI against a fake Orca whose `bot list` marks `self` as the calling bot.
function fixture(t,{self,registry=[sol,haiku,luna],botListFails=false}={}){
  const dir=mkdtempSync(join(tmpdir(),'brain-pin-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const bots=[{id:BOT_ID,name:'AI Research',self:self==='AI Research'},{id:'other-id',name:'Market Research',self:self==='Market Research'}];
  const orca=join(dir,'orca');
  writeFileSync(orca,`#!/usr/bin/env node
const [a,b]=process.argv.slice(2);
if(a==='bot'&&b==='list'){${botListFails?'process.exit(1);':''}console.log(${JSON.stringify(JSON.stringify({ok:true,result:{bots}}))});}
else console.log(JSON.stringify({ok:true,result:{rateLimits:{}}}));
`);
  chmodSync(orca,0o755);
  const profile={employeeId:'e',allowedFunctions:['research','planning'],functions:{research:['sol-medium','haiku-low'],planning:['sol-medium']},
    workloads:{research:{synthesis:['sol-medium','haiku-low']},planning:{routine:['sol-medium']}},liveCapacity:false,
    botPins:{'AI Research':'luna-xhigh',[BOT_ID]:'luna-xhigh'}};
  const write=(name,value)=>{const path=join(dir,name);writeFileSync(path,JSON.stringify(value));return path;};
  const config=write('config.json',{statePath:join(dir,'ledger.json'),limits:{micros:1000,calls:50,taskCalls:5,messagesPerTask:2},profile,registry});
  const run=(...args)=>spawnSync(process.execPath,[cli,args[0],config,...args.slice(1)],{encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:orca}});
  return {run,write,pick:(...args)=>run('pick',...args)};
}
const LUNA='--agent codex --model gpt-6-luna --effort xhigh';
const SOL='--agent codex --model gpt-6.2-sol --effort medium';
const flags=result=>{assert.equal(result.status,0,result.stderr);return result.stdout.trim();};

test('a pick for the AI Research bot gives Luna xhigh however its name is written',t=>{
  const {pick}=fixture(t);
  for(const owner of ['AI Research','ai-research','bot:AI Research',BOT_ID])
    assert.equal(flags(pick('synthesis','research','--owner',owner,'--no-record')),LUNA,owner);
});

test('a pick by the AI Research bot gives Luna xhigh without or despite --owner',t=>{
  const {pick}=fixture(t,{self:'AI Research'});
  assert.equal(flags(pick('synthesis','research','--no-record')),LUNA);
  assert.equal(flags(pick('synthesis','research','--owner','Market Research','--no-record')),LUNA);
  assert.equal(flags(pick('routine','planning','--no-record')),LUNA,'every function, not only research');
});

test('other bots route as before',t=>{
  const {pick}=fixture(t,{self:'Market Research'});
  assert.equal(flags(pick('synthesis','research','--no-record')),SOL);
  assert.equal(flags(pick('synthesis','research','--owner','Market Research','--no-record')),SOL);
});

test('when Luna xhigh is unavailable the pick says so and substitutes nothing',t=>{
  for(const registry of [[sol,haiku],[sol,haiku,{...luna,available:false}],[sol,haiku,{...luna,hostVerified:false}],[sol,haiku,{...luna,quota:0}]]){
    const result=fixture(t,{registry}).pick('synthesis','research','--owner','AI Research');
    assert.equal(result.status,1);assert.equal(result.stdout,'');
    assert.match(result.stderr,/AI Research is pinned to luna-xhigh.*unavailable.*no other model/);
  }
});

test('a pick with no --owner is refused when Orca cannot say which bot is calling',t=>{
  const {pick}=fixture(t,{botListFails:true});
  const result=pick('synthesis','research','--no-record');
  assert.equal(result.status,1);assert.equal(result.stdout,'');assert.match(result.stderr,/--owner/);
  assert.equal(flags(pick('synthesis','research','--owner','Market Research','--no-record')),SOL);
});

const failure=(agent,extra={})=>({agent,failureKind:'usageLimitReached',resetsAt:new Date(Date.now()+60000).toISOString(),taskId:'task_abc',dispatchId:'ctx_abc',function:'research',workload:'synthesis',...extra});

test('failover for an AI Research worker never moves off Luna xhigh',t=>{
  const {run,write}=fixture(t);
  const limited=run('failover',write('codex.json',failure('codex',{owner:'ai-research'})));
  assert.equal(limited.status,1);assert.equal(limited.stdout,'');
  assert.match(limited.stderr,/AI Research is pinned to luna-xhigh.*unavailable/);
  const other=fixture(t,{self:'AI Research'});
  const retry=other.run('failover',other.write('claude.json',failure('claude')));
  assert.equal(retry.status,0,retry.stderr);
  assert.match(retry.stdout,/--agent codex --model gpt-6-luna --effort xhigh/);
});

test('failover finds the AI Research bot from the failed dispatch it picked',t=>{
  const {run,write}=fixture(t);
  const picked=run('pick','synthesis','research','--owner','AI Research');
  const reservation=/Pick (\S+) reserved/.exec(picked.stderr)[1];
  // Stand in for attach: the ledger record now carries the failed dispatch.
  write('ledger.json',{version:1,spent:0,calls:1,messages:[],quota:{},
    records:[{id:reservation,kind:'worker',source:'pick',pickOwner:'AI Research',dispatchId:'ctx_abc',modelId:'luna-xhigh',status:'dispatched'}]});
  const result=run('failover',write('codex.json',failure('codex')));
  assert.equal(result.status,1);assert.match(result.stderr,/pinned to luna-xhigh/);
});

test('a route for the AI Research bot shows Luna xhigh',t=>{
  const {run,write}=fixture(t,{self:'AI Research'});
  const result=run('route',write('task.json',{id:'task_1',function:'research',workload:'synthesis',minStrength:1,contextTokens:500}));
  assert.equal(JSON.parse(result.stdout).model.id,'luna-xhigh');
});
