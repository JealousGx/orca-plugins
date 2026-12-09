import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {collect} from '../src/runtime.mjs';

const limits = {micros: 1000, calls: 20, taskCalls: 3, messagesPerTask: 2};
const profile = {employeeId: 'engineer', allowedFunctions: ['coding'], functions: {coding: ['cheap']}, workloads: {coding: {routine: ['cheap']}}, minConfidence: .85, liveCapacity: false};
const registry = [{id: 'cheap', agent: 'claude', modelId: 'verified', effort: 'low', hostVerified: true, available: true, quota: 20, costMicros: 20, capabilities: ['coding'], strength: 1, contextTokens: 1000}];
const names = ['a', 'b', 'u', 'l'];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-collect-owner-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return {dir, store: new Store(join(dir, 'ledger'), limits)};
}

// A coding pick attached to its own dispatch; its worker finished and reported.
function attachedPick(store, {id, owner, n}) {
  store.reserve({id, taskId: 'pending_' + n, modelId: 'cheap', micros: 20, quota: 20, source: 'pick', pickFunction: 'coding', pickOwner: owner});
  store.attach(id, {taskId: 'task_' + n, dispatchId: 'ctx_' + n});
}

const statuses = store => Object.fromEntries(store.snapshot().records.map(r => [r.id, r.status]));

// Orca answers for every dispatch in `names`: completed, with an accepted worker_done.
function orca(calls = []) {
  const tasks = names.map(n => ({id: 'task_' + n, status: 'completed', result: JSON.stringify({provenance: 'worker_report', outcome: 'succeeded', messageId: 'msg_' + n, reportedBy: 'agent_' + n, subject: 'done', body: 'ok'})}));
  return async args => {
    calls.push(args);
    if (args[1] === 'worker-show') {
      const dispatchId = args[args.indexOf('--dispatch') + 1], n = dispatchId.slice(4);
      return {result: {dispatch: {id: dispatchId, taskId: 'task_' + n, runId: 'run_1', status: 'completed'}, worker: {agentTerminalHandle: 'agent_' + n}}};
    }
    if (args[1] === 'task-list') return {result: {tasks}};
    throw Error('Unexpected ' + args.join(' '));
  };
}

test('collect settles only the picks its owner made', async t => {
  const {store} = fixture(t);
  attachedPick(store, {id: 'pick_a', owner: 'alpha', n: 'a'});
  attachedPick(store, {id: 'pick_b', owner: 'beta', n: 'b'});
  const calls = [];
  const done = await collect({store, runner: orca(calls), owner: 'alpha'});
  assert.deepEqual(done.settled.map(r => r.id), ['pick_a']);
  assert.deepEqual(done.pending, []);
  assert.equal(calls.some(args => args.includes('ctx_b')), false, 'another bot\'s dispatch is not even read');
  assert.deepEqual(statuses(store), {pick_a: 'settled', pick_b: 'dispatched'});
});

test('a pick with no owner is left pending by owner collects and settled only by --all', async t => {
  const {store} = fixture(t);
  attachedPick(store, {id: 'pick_u', owner: undefined, n: 'u'});
  attachedPick(store, {id: 'pick_a', owner: 'alpha', n: 'a'});
  const owned = await collect({store, runner: orca(), owner: 'alpha'});
  assert.deepEqual(owned.settled.map(r => r.id), ['pick_a']);
  assert.deepEqual(owned.pending.map(p => [p.id, p.reason]), [['pick_u', 'Pick has no owner; only collect --all can settle it']]);
  assert.equal(statuses(store).pick_u, 'dispatched');
  const sweep = await collect({store, runner: orca(), all: true});
  assert.deepEqual(sweep.settled.map(r => r.id).sort(), ['pick_a', 'pick_u']);
  assert.deepEqual(sweep.pending, []);
  assert.deepEqual(statuses(store), {pick_u: 'settled', pick_a: 'settled'});
});

test('collect without an owner settles no pick, and still settles launch records as before', async t => {
  const {store} = fixture(t);
  attachedPick(store, {id: 'pick_a', owner: 'alpha', n: 'a'});
  store.reserve({id: 'launch_l', taskId: 'task_l', modelId: 'cheap', micros: 20, quota: 20, provider: 'claude'});
  store.mark('launch_l', 'dispatched', 'ctx_l');
  const done = await collect({store, runner: orca()});
  assert.deepEqual(done.settled.map(r => r.id), ['launch_l']);
  assert.equal(statuses(store).pick_a, 'dispatched');
});

test('an unattached pick of another owner is not reported to this owner', async t => {
  const {store} = fixture(t);
  store.reserve({id: 'pick_b', taskId: 'pending_b', modelId: 'cheap', micros: 20, quota: 20, source: 'pick', pickFunction: 'coding', pickOwner: 'beta'});
  const done = await collect({store, runner: orca(), owner: 'alpha'});
  assert.deepEqual(done, {settled: [], pending: [], checked: [], unverified: []});
});

test('the collect command settles by --owner, by the configured employee when omitted, or by --all', t => {
  const {dir, store} = fixture(t);
  const config = join(dir, 'config.json'), fakeOrca = join(dir, 'fake-orca');
  const cliNames = ['e', 'a', 'b'];
  writeFileSync(config, JSON.stringify({statePath: store.path, limits, profile, registry}));
  writeFileSync(fakeOrca, `#!${process.execPath}
const args = process.argv.slice(2);
const reply = value => console.log(JSON.stringify({result: value}));
const names = ${JSON.stringify(cliNames)};
if (args[1] === 'worker-show') {
  const dispatchId = args[args.indexOf('--dispatch') + 1], n = dispatchId.slice(4);
  reply({dispatch: {id: dispatchId, taskId: 'task_' + n, runId: 'run_1', status: 'completed'}, worker: {agentTerminalHandle: 'agent_' + n}});
} else if (args[1] === 'task-list') {
  reply({tasks: names.map(n => ({id: 'task_' + n, status: 'completed', result: JSON.stringify({provenance: 'worker_report', outcome: 'succeeded', messageId: 'msg_' + n, reportedBy: 'agent_' + n, subject: 'done', body: 'ok'})}))});
} else reply({});
`, {mode: 0o700});
  const picked = owner => {
    const args = owner ? ['--owner', owner] : [];
    const x = spawnSync(process.execPath, ['src/cli.mjs', 'pick', config, 'routine', ...args], {encoding: 'utf8'});
    assert.equal(x.status, 0, x.stderr);
  };
  picked(undefined);
  picked('alpha');
  picked('beta');
  const [engineer, alpha, beta] = store.snapshot().records;
  assert.deepEqual([engineer.pickOwner, alpha.pickOwner, beta.pickOwner], ['engineer', 'alpha', 'beta']);
  for (const [record, n] of [[engineer, 'e'], [alpha, 'a'], [beta, 'b']]) store.attach(record.id, {taskId: 'task_' + n, dispatchId: 'ctx_' + n});
  const collectCli = (...args) => spawnSync(process.execPath, ['src/cli.mjs', 'collect', config, ...args],
    {encoding: 'utf8', env: {...process.env, ORCA_CLI_COMMAND: fakeOrca}});
  const settledIds = result => JSON.parse(result.stdout).settled.map(r => r.id);

  const owned = collectCli('--owner', 'alpha');
  assert.equal(owned.status, 0, owned.stderr);
  assert.deepEqual(settledIds(owned), [alpha.id]);
  const plain = collectCli();
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(settledIds(plain), [engineer.id]);
  assert.deepEqual(Object.values(statuses(store)).sort(), ['dispatched', 'settled', 'settled']);
  const sweep = collectCli('--all');
  assert.equal(sweep.status, 0, sweep.stderr);
  assert.deepEqual(settledIds(sweep).sort(), [alpha.id, beta.id, engineer.id].sort());
  assert.deepEqual(Object.values(statuses(store)), ['settled', 'settled', 'settled']);

  const both = collectCli('--owner', 'alpha', '--all');
  assert.equal(both.status, 1);
  assert.match(both.stderr, /either --owner or --all/);
  const bare = collectCli('--owner');
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /--owner requires one value/);
});
