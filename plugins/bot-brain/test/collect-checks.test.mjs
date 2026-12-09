import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {collect,prNumbers,prSettleMs} from '../src/runtime.mjs';
import {observations} from '../src/learning.mjs';

const limits={micros:1000,calls:20,taskCalls:3,messagesPerTask:2};
const origin='github.com/acme/widget';
const learning={classKey:'["coding","routine"]',identity:'["cheap"]',reason:'cold-start preference'};
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'brain-checks-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return new Store(join(dir,'ledger'),limits);}
// A recorded coding pick for the widget repo, attached to dispatch ctx_1 on the worker's branch.
function pick(store,{withLearning=true,branch='bot/widget'}={}){
  store.reserve({id:'p1',taskId:'pick_p1',modelId:'cheap',micros:20,quota:20,provider:'claude',source:'pick',pickFunction:'coding',pickOwner:'boss',
    repoLock:{commonDir:'/repos/widget/.git',origin},...(withLearning?{learning}:{})});
  store.attach('p1',{taskId:'task_1',dispatchId:'ctx_1',branch});
  return store.snapshot().records[0];
}
// Orca for ctx_1. `report` null means the task carries no worker_done.
function orca({status='completed',report={},lastFailure=null,stage='process_stopped',observed='exited',state='stopped'}={}){
  return async args=>{
    if(args[1]==='worker-show')return {result:{
      dispatch:{id:'ctx_1',taskId:'task_1',runId:'run_1',status,lastFailure,dispatchedAt:'2026-12-04 12:00:00',completedAt:'2026-12-04T12:10:00.000Z'},
      worker:{agentTerminalHandle:'agent_1',state,stage},observation:{status:observed,exactWorker:true}}};
    if(args[1]==='task-list')return {result:{tasks:[{id:'task_1',status:report===null?'blocked':status,result:report===null?null:JSON.stringify({
      provenance:'worker_report',outcome:status==='failed'?'failed':'succeeded',messageId:'msg_1',reportedBy:'agent_1',subject:'done',body:'tests pass',...report})}]}};
    throw Error('Unexpected '+args.join(' '));
  };
}
// GitHub CLI stand-in for one repo set. `prs` maps 'owner/repo#n' to a PR: `gh pr view` reads one and
// `gh pr list` lists a repo's. A PR with no headRefName is on the test worker's branch, `bot/widget`.
// `commits` maps 'owner/repo' to its default-branch commits for `gh api`.
function github(prs,calls=[],commits={}){
  return async args=>{
    calls.push(args);
    const repo=args[args.indexOf('--repo')+1];
    const full=(key,pr)=>({number:Number(key.split('#')[1]),url:`https://github.com/${key.replace('#','/pull/')}`,mergeCommit:null,mergedAt:null,closedAt:null,title:'',body:'',headRefName:'bot/widget',...pr});
    if(args[0]==='pr'&&args[1]==='view'){
      const key=repo+'#'+Number(args[2]);
      if(!prs[key])throw Error('no such PR');
      return full(key,prs[key]);
    }
    if(args[0]==='pr'&&args[1]==='list')return Object.entries(prs).filter(([k])=>k.startsWith(repo+'#')).map(([k,pr])=>full(k,pr));
    if(args[0]==='api'){
      const m=/^repos\/([^/]+\/[^/?]+)\/commits\?/.exec(args[1]);
      assert.ok(m,args[1]);
      return (commits[m[1]]??[]).map(message=>({sha:'f'.repeat(40),commit:{message}}));
    }
    throw Error('Unexpected gh '+args.join(' '));
  };
}
const DAY=86400000;
const later=at=>new Date(Date.parse(at)+60000).toISOString();

test('a worker that stopped without worker_done is settled with no outcome, keeping the evidence, since a lost report is not a failure',async t=>{
  const store=fixture(t);pick(store);
  const c=await collect({store,runner:orca({status:'failed',report:null,lastFailure:'stopped'}),owner:'boss',gh:github({})});
  assert.deepEqual(c.settled.map(r=>r.id),['p1']);
  const r=store.snapshot().records[0];
  assert.equal(r.status,'settled');assert.equal(r.costBasis,'estimate');
  assert.equal(r.report.outcome,'failed');assert.equal(r.report.source,'orca');assert.match(r.report.subject,/stopped/);
  assert.equal(r.outcome,undefined);assert.equal(r.verifiedBy,undefined);
  assert.match(r.evidenceNote,/ctx_1.*stopped.*no worker_done/);
  assert.equal(r.repoLock.origin,origin,'the settled pick keeps its repository');
  assert.equal(observations(store.snapshot()).length,0);
});

test('a lost worker is settled but teaches nothing, since Orca cannot tell why it ended',async t=>{
  const store=fixture(t);pick(store);
  await collect({store,runner:orca({status:'failed',report:null,lastFailure:'lost'}),owner:'boss',gh:github({})});
  const r=store.snapshot().records[0];
  assert.equal(r.status,'settled');assert.equal(r.outcome,undefined);
});

for(const [name,opts] of [
  ['a failed dispatch whose agent may still be running',{status:'failed',report:null,lastFailure:'stopped',observed:'unverifiable',state:'ready',stage:'input_accepted'}],
  ['an open dispatch whose agent exited',{status:'dispatched',report:null,observed:'exited',state:'ready',stage:'input_accepted'}],
  ['a completed dispatch with no worker_done on its task',{status:'completed',report:null}],
])
test(name+' stays pending',async t=>{
  const store=fixture(t);pick(store);
  const c=await collect({store,runner:orca(opts),owner:'boss',gh:github({})});
  assert.equal(c.settled.length,0);assert.equal(c.pending.length,1);
  assert.equal(store.snapshot().records[0].status,'dispatched');
});

test('a merged PR is not a success until it has held up for the settle window',async t=>{
  const store=fixture(t),r=pick(store),calls=[],mergedAt=later(later(r.at));
  const gh=github({'acme/widget#12':{state:'MERGED',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1234567890'},headRefName:'bot/widget'}},calls);
  const runner=orca({report:{body:'Opened https://github.com/Acme/widget/pull/12, tests pass'}}),now=Date.parse(mergedAt)+60000;
  const c=await collect({store,runner,owner:'boss',gh,now});
  assert.deepEqual(c.checked,[]);
  let x=store.snapshot().records[0];
  assert.equal(x.outcome,undefined,'a fresh merge is pending');
  assert.equal(x.prRecheckAt,new Date(Date.parse(mergedAt)+3*DAY).toISOString());
  await collect({store,runner,owner:'boss',gh,now:now+2*DAY});
  assert.equal(calls.length,1,'nothing is looked up again before the window ends');
  const done=await collect({store,runner,owner:'boss',gh,now:Date.parse(mergedAt)+3*DAY+1000});
  assert.deepEqual(done.checked.map(x=>[x.id,x.success]),[['p1',true]]);
  x=store.snapshot().records[0];
  assert.equal(x.outcome.success,true);assert.match(x.outcome.evidenceRef,/PR #12 merged as abcdef1.*held 3 days with no revert or follow-up fix/);
  assert.equal(x.outcome.durationMs,600000);assert.equal(x.verifiedBy,'collect');
  const before=calls.length;
  await collect({store,runner,owner:'boss',gh,now:Date.parse(mergedAt)+10*DAY});
  assert.equal(calls.length,before,'a checked record is never looked up again');
});

test('the settle window is configurable',async t=>{
  const store=fixture(t),r=pick(store),mergedAt=later(later(r.at));
  const gh=github({'acme/widget#12':{state:'MERGED',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1'}}});
  const runner=orca({report:{body:'PR #12'}});
  await collect({store,runner,owner:'boss',gh,now:Date.parse(mergedAt)+DAY+1000,prSettleMs:DAY});
  assert.equal(store.snapshot().records[0].outcome.success,true);
});

test('an open PR is re-checked at most every 15 minutes, then waits out the window once it merges',async t=>{
  const store=fixture(t),r=pick(store),calls=[],prs={'acme/widget#7':{state:'OPEN',createdAt:later(r.at)}};
  const runner=orca({report:{subject:'PR #7 open, not merged'}}),now=Date.parse(r.at)+5*60000;
  await collect({store,runner,owner:'boss',gh:github(prs,calls),now});
  assert.equal(store.snapshot().records[0].outcome,undefined);
  await collect({store,runner,owner:'boss',gh:github(prs,calls),now:now+60000});
  assert.equal(calls.length,1);
  const mergedAt=new Date(now+10*60000).toISOString();
  prs['acme/widget#7']={state:'MERGED',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'1234567abc'}};
  await collect({store,runner,owner:'boss',gh:github(prs,calls),now:now+16*60000});
  assert.equal(calls.length,2);assert.equal(store.snapshot().records[0].outcome,undefined);
  await collect({store,runner,owner:'boss',gh:github(prs,calls),now:Date.parse(mergedAt)+3*DAY});
  assert.equal(store.snapshot().records[0].outcome.success,true);
});

const closedAt=r=>later(later(r.at));
test('a PR closed without merging is a verified failure once the window passes',async t=>{
  const store=fixture(t),r=pick(store,{branch:'bot/three'}),runner=orca({report:{body:'See PR 3'}});
  const gh=github({'acme/widget#3':{state:'CLOSED',createdAt:later(r.at),closedAt:closedAt(r),headRefName:'bot/three'}});
  await collect({store,runner,owner:'boss',gh,now:Date.parse(closedAt(r))+DAY});
  assert.equal(store.snapshot().records[0].outcome,undefined);
  await collect({store,runner,owner:'boss',gh,now:Date.parse(closedAt(r))+3*DAY});
  const x=store.snapshot().records[0];
  assert.equal(x.outcome.success,false);assert.match(x.outcome.evidenceRef,/PR #3 closed without merge/);
});

test('a closed PR superseded by a merged PR that references it records no outcome and is not checked again',async t=>{
  for(const successor of [{title:'Redo widget',body:'Supersedes #3'},{title:'Widget v2',headRefName:'bot/three'}]){
    const store=fixture(t),r=pick(store,{branch:'bot/three'}),calls=[],runner=orca({report:{body:'See PR 3'}});
    const gh=github({'acme/widget#3':{state:'CLOSED',createdAt:later(r.at),closedAt:closedAt(r),headRefName:'bot/three'},
      'acme/widget#4':{state:'MERGED',createdAt:closedAt(r),mergedAt:closedAt(r),...successor}},calls);
    const c=await collect({store,runner,owner:'boss',gh,now:Date.parse(closedAt(r))+3*DAY});
    assert.deepEqual(c.checked,[]);
    const x=store.snapshot().records[0];
    assert.equal(x.outcome,undefined,JSON.stringify(successor));assert.equal(x.prCheck,'superseded');
    assert.match(x.evidenceNote,/PR #3 closed and superseded by merged PR #4/);
    const before=calls.length;
    await collect({store,runner,owner:'boss',gh,now:Date.parse(closedAt(r))+30*DAY});
    assert.equal(calls.length,before);
  }
});

test('a merge reverted within the window is a failure',async t=>{
  for(const [extra,commits,by] of [
    [{'acme/widget#13':{state:'MERGED',title:'Revert "Add widget"',body:'Reverts Acme/widget#12',createdAt:'2099-01-01T00:00:00Z'}},{},/reverted by PR #13/],
    [{},{'acme/widget':['Revert "Add widget"\n\nThis reverts commit abcdef1234567890.']},/reverted by commit fffffff/],
  ]){
    const store=fixture(t),r=pick(store),mergedAt=later(later(r.at));
    const gh=github({'acme/widget#12':{state:'MERGED',title:'Add widget',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1234567890'}},...extra},[],commits);
    await collect({store,runner:orca({report:{body:'PR #12'}}),owner:'boss',gh,now:Date.parse(mergedAt)+3*DAY});
    const x=store.snapshot().records[0];
    assert.equal(x.outcome.success,false);assert.match(x.outcome.evidenceRef,by);
  }
});

test('a merge followed by a fix PR for the same work within the window is a failure',async t=>{
  for(const fix of [{title:'Fix widget crash from #12'},{title:'Widget tweaks',body:'Follow-up to #12: handles the empty case'},{title:'Fix regression',body:'Repairs what bot/widget-12 broke'}]){
    const store=fixture(t),r=pick(store,{branch:'bot/widget-12'}),mergedAt=later(later(r.at));
    const gh=github({'acme/widget#12':{state:'MERGED',title:'Add widget',headRefName:'bot/widget-12',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1'}},
      'acme/widget#14':{state:'MERGED',createdAt:new Date(Date.parse(mergedAt)+DAY).toISOString(),body:'',...fix}});
    await collect({store,runner:orca({report:{body:'PR #12'}}),owner:'boss',gh,now:Date.parse(mergedAt)+3*DAY});
    const x=store.snapshot().records[0];
    assert.equal(x.outcome?.success,false,JSON.stringify(fix));assert.match(x.outcome.evidenceRef,/followed by fix PR #14/);
  }
});

test('later PRs that only mention the merge, or come after the window, do not count against it',async t=>{
  for(const other of [
    {title:'Add widget docs',body:'Builds on #12',createdAt:'+1'},
    {title:'Fix widget crash from #12',createdAt:'+4'},
    {title:'Fix unrelated bug',body:'Fixes #40',createdAt:'+1'},
  ]){
    const store=fixture(t),r=pick(store),mergedAt=later(later(r.at));
    const createdAt=new Date(Date.parse(mergedAt)+Number(other.createdAt)*DAY).toISOString();
    const gh=github({'acme/widget#12':{state:'MERGED',title:'Add widget',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1'}},
      'acme/widget#14':{state:'MERGED',body:'',...other,createdAt}});
    await collect({store,runner:orca({report:{body:'PR #12'}}),owner:'boss',gh,now:Date.parse(mergedAt)+5*DAY});
    assert.equal(store.snapshot().records[0].outcome?.success,true,JSON.stringify(other));
  }
});

test('PRs the worker itself reported never count as fixes of each other',async t=>{
  const store=fixture(t),r=pick(store),mergedAt=later(later(r.at));
  const gh=github({'acme/widget#12':{state:'MERGED',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1'}},
    'acme/widget#13':{state:'MERGED',title:'Fix lint from #12',createdAt:later(mergedAt),mergedAt:later(later(mergedAt)),mergeCommit:{oid:'bcdef12'}}});
  await collect({store,runner:orca({report:{body:'PR #12 and PR #13'}}),owner:'boss',gh,now:Date.parse(mergedAt)+4*DAY});
  assert.equal(store.snapshot().records[0].outcome.success,true);
});

// A coding pick for the widget repo, attached to worker `n` (dispatch ctx_<n>, task task_<n>) on its own `branch`.
function workerPick(store,{id,n,branch}){
  store.reserve({id,taskId:'pick_'+id,modelId:'cheap',micros:20,quota:20,provider:'claude',source:'pick',pickFunction:'coding',pickOwner:'boss',
    repoLock:{commonDir:'/repos/widget/.git',origin},learning});
  store.attach(id,{taskId:'task_'+n,dispatchId:'ctx_'+n,branch});
  return store.snapshot().records.find(r=>r.id===id);
}
// Orca for two workers in run_1: dispatch ctx_<n> is task task_<n>, run by agent_<n>. `reports` maps n to the
// worker_done fields that agent sent; a worker missing from it sent nothing.
function twoWorkerOrca(reports){
  return async args=>{
    if(args[1]==='worker-show'){
      const dispatchId=args[args.indexOf('--dispatch')+1],n=dispatchId.slice('ctx_'.length);
      return {result:{dispatch:{id:dispatchId,taskId:'task_'+n,runId:'run_1',status:'completed',dispatchedAt:'2026-12-04 12:00:00',completedAt:'2026-12-04T12:10:00.000Z'},
        worker:{agentTerminalHandle:'agent_'+n}}};
    }
    if(args[1]==='task-list')return {result:{tasks:Object.entries(reports).map(([n,report])=>({id:'task_'+n,status:'completed',result:JSON.stringify({
      provenance:'worker_report',outcome:'succeeded',messageId:'msg_'+n,reportedBy:'agent_'+n,subject:'done',body:'tests pass',...report})}))}};
    throw Error('Unexpected '+args.join(' '));
  };
}

test('a worker is not credited with a PR another worker on the same repo opened, even when its report cites that PR',async t=>{
  const store=fixture(t);
  const a=workerPick(store,{id:'pa',n:'a',branch:'Acme/alpha'}),b=workerPick(store,{id:'pb',n:'b',branch:'Acme/beta'});
  const mergedAt=later(later(b.at));
  const gh=github({'acme/widget#21':{state:'MERGED',headRefName:'Acme/beta',createdAt:later(b.at),mergedAt,mergeCommit:{oid:'abcdef1'}}});
  const runner=twoWorkerOrca({a:{body:'Built on PR #21'},b:{body:'Opened PR #21'}});
  await collect({store,runner,owner:'boss',gh,now:Date.parse(mergedAt)+3*DAY+1000});
  const [recA,recB]=store.snapshot().records;
  assert.equal(recA.outcome,undefined,'PR #21 is on worker B\'s branch, so it is not A\'s outcome');
  assert.equal(recA.prCheck,'none');
  assert.equal(recB.outcome.success,true);
  assert.match(recB.outcome.evidenceRef,/PR #21 merged/);
});

test('workers sharing one workspace branch are not credited with its PR, since either could have opened it',async t=>{
  const store=fixture(t);
  const a=workerPick(store,{id:'pa',n:'a',branch:'Acme/shared'});workerPick(store,{id:'pb',n:'b',branch:'Acme/shared'});
  const mergedAt=later(later(a.at));
  const gh=github({'acme/widget#21':{state:'MERGED',headRefName:'Acme/shared',createdAt:later(a.at),mergedAt,mergeCommit:{oid:'abcdef1'}}});
  await collect({store,runner:twoWorkerOrca({a:{body:'Opened PR #21'},b:{body:'Opened PR #21'}}),owner:'boss',gh,now:Date.parse(mergedAt)+3*DAY+1000});
  for(const x of store.snapshot().records){assert.equal(x.outcome,undefined);assert.equal(x.prCheck,'none');}
});

test('a later worker reusing a branch after the first settled still gets its own PR',async t=>{
  const store=fixture(t);
  workerPick(store,{id:'pa',n:'a',branch:'Acme/shared'});
  store.update(s=>{const x=s.records[0];x.status='settled';x.settledAt=new Date(Date.now()-1000).toISOString();x.at=new Date(Date.now()-5000).toISOString();});
  const b=workerPick(store,{id:'pb',n:'b',branch:'Acme/shared'}),mergedAt=later(later(b.at));
  const gh=github({'acme/widget#22':{state:'MERGED',headRefName:'Acme/shared',createdAt:later(b.at),mergedAt,mergeCommit:{oid:'abcdef1'}}});
  await collect({store,runner:twoWorkerOrca({b:{body:'Opened PR #22'}}),owner:'boss',gh,now:Date.parse(mergedAt)+3*DAY+1000});
  assert.equal(store.snapshot().records.find(x=>x.id==='pb').outcome.success,true);
});

test('a worker with no recorded branch is credited with no PR, since nothing ties the PR to it',async t=>{
  const store=fixture(t),d=workerPick(store,{id:'pd',n:'d',branch:undefined}),mergedAt=later(later(d.at));
  const gh=github({'acme/widget#12':{state:'MERGED',createdAt:later(d.at),mergedAt,mergeCommit:{oid:'abcdef1'}}});
  await collect({store,runner:twoWorkerOrca({d:{body:'PR #12'}}),owner:'boss',gh,now:Date.parse(mergedAt)+3*DAY+1000});
  const x=store.snapshot().records[0];
  assert.equal(x.branch,undefined);
  assert.equal(x.outcome,undefined);assert.equal(x.prCheck,'none');
});

test('a GitHub error after the window leaves the outcome pending and retries in 15 minutes',async t=>{
  const store=fixture(t),r=pick(store),mergedAt=later(later(r.at)),pr={state:'MERGED',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1'}};
  let failing=true;
  const gh=async args=>{if(args[1]==='list'&&failing)throw Error('rate limited');return github({'acme/widget#12':pr})(args);};
  const runner=orca({report:{body:'PR #12'}}),now=Date.parse(mergedAt)+3*DAY;
  await collect({store,runner,owner:'boss',gh,now});
  assert.equal(store.snapshot().records[0].outcome,undefined);
  failing=false;
  await collect({store,runner,owner:'boss',gh,now:now+60000});
  assert.equal(store.snapshot().records[0].outcome,undefined,'not before the retry interval');
  await collect({store,runner,owner:'boss',gh,now:now+16*60000});
  assert.equal(store.snapshot().records[0].outcome.success,true);
});

test('PRs from before the pick, from other repos, or for records without learning data are not used',async t=>{
  for(const [report,prs,withLearning] of [
    [{body:'Updated PR #4'},{'acme/widget#4':{state:'MERGED',createdAt:'2020-01-01T00:00:00Z',mergedAt:'2020-01-02T00:00:00Z',mergeCommit:{oid:'aaaaaaa'}}},true],
    [{body:'https://github.com/acme/other/pull/5'},{},true],
    [{body:'PR #6'},{'acme/widget#6':{state:'MERGED',createdAt:'2099-01-01T00:00:00Z',mergedAt:'2099-01-01T00:00:00Z',mergeCommit:{oid:'bbbbbbb'}}},false],
  ]){
    const store=fixture(t);pick(store,{withLearning});const calls=[];
    const c=await collect({store,runner:orca({report}),owner:'boss',gh:github(prs,calls)});
    assert.deepEqual(c.checked,[]);assert.equal(store.snapshot().records[0].outcome,undefined,JSON.stringify(report));
    const before=calls.length;
    await collect({store,runner:orca({report}),owner:'boss',gh:github(prs,calls),now:Date.now()+86400000});
    assert.equal(calls.length,before,'a report with no PR from this run is not looked up again');
    if(!withLearning)assert.equal(calls.length,0);
  }
});

test('prNumbers reads PR references for one repo only',()=>{
  assert.deepEqual(prNumbers('PR #12 and PRs #13, https://github.com/Acme/Widget/pull/14 not github.com/x/y/pull/15; pull request 16',origin),[12,13,14,16]);
  assert.deepEqual(prNumbers('PR 60 merged',origin),[60]);
  assert.deepEqual(prNumbers('no links',origin),[]);
});

test('collect lists settled jobs with no checked outcome, with dispatch ID, bot and age, and says when a PR check is still running',async t=>{
  const store=fixture(t),r=pick(store),settledAt=Date.now();
  const runner=orca({report:{body:'tests pass'}});
  let c=await collect({store,runner,owner:'boss',gh:github({}),now:settledAt+5*3600000});
  assert.equal(c.unverified.length,1);
  const [u]=c.unverified;
  assert.equal(u.id,'p1');assert.equal(u.dispatchId,'ctx_1');assert.equal(u.bot,'boss');
  assert.ok(u.ageHours>=4.9&&u.ageHours<=5.1,String(u.ageHours));assert.equal(u.waitingFor,undefined);
  await store.verify('p1',{success:true,durationMs:1,evidenceRef:'coordinator test'},'boss');
  c=await collect({store,runner,owner:'boss',gh:github({})});
  assert.deepEqual(c.unverified,[]);
});

test('a job whose merged PR is in its settle window is listed as waiting, not as needing a verdict',async t=>{
  const store=fixture(t),r=pick(store),mergedAt=later(later(r.at));
  const gh=github({'acme/widget#12':{state:'MERGED',createdAt:later(r.at),mergedAt,mergeCommit:{oid:'abcdef1'}}});
  const c=await collect({store,runner:orca({report:{body:'PR #12'}}),owner:'boss',gh,now:Date.parse(mergedAt)+60000});
  assert.match(c.unverified[0].waitingFor,/PR check until /);
});

test('jobs of other bots are not listed for this caller',async t=>{
  const store=fixture(t);pick(store);
  await collect({store,runner:orca({report:{body:'tests pass'}}),owner:'boss',gh:github({})});
  const c=await collect({store,runner:orca(),owner:'someone-else',gh:github({})});
  assert.deepEqual(c.unverified,[]);
});

test('the settle window comes from config collect.prSettleDays, defaulting to 3 days',()=>{
  assert.equal(prSettleMs({}),3*DAY);
  assert.equal(prSettleMs({collect:{prSettleDays:7}}),7*DAY);
  assert.equal(prSettleMs({collect:{prSettleDays:0.5}}),DAY/2);
  for(const bad of [-1,'3',Number.NaN])assert.throws(()=>prSettleMs({collect:{prSettleDays:bad}}),/prSettleDays/);
});
