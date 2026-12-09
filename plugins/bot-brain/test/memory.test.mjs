import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {memoryCommand} from '../src/memory.mjs';

const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
const sqliteTest = {skip: !DatabaseSync};

function fixture(t) {
  const botsDir = mkdtempSync(join(tmpdir(), 'brain-memory-'));
  t.after(() => rmSync(botsDir, {recursive: true, force: true}));
  function createBot(name) {
    const folder = join(botsDir, name);
    mkdirSync(folder);
    writeFileSync(join(folder, 'bot.json'), JSON.stringify({id: `${name}-id`}));
    return folder;
  }
  const folder = createBot('chief');
  const index = join(folder, 'MEMORY.md');
  const forgetCalls = [];
  const runner = async args => {
    if (args[1] === 'list') {
      assert.deepEqual(args, ['bot', 'list', '--environment', 'local', '--json']);
      return {ok: true, result: {bots: [{id: 'chief-id', self: true, chats: {current: {home: true}}}]}};
    }
    const line = args[4];
    assert.deepEqual(args, ['bot', 'memory', 'forget', '--fact', line, '--environment', 'local', '--json']);
    forgetCalls.push(line);
    const before = readFileSync(index, 'utf8');
    const after = before.split('\n').filter(existing => existing.trimEnd() !== line.trimEnd()).join('\n');
    if (before === after) {
      const result = {ok: false, error: {code: 'invalid_argument', message: 'No line in MEMORY.md states that fact. Pass its words as the line has them.'}};
      throw Object.assign(new Error('Orca exited with status 1'), {stdout: JSON.stringify(result)});
    }
    writeFileSync(index, after);
    return {ok: true, result: {forgot: true}};
  };
  const dataDir = join(botsDir, 'shared');
  const run = async (...args) => {
    const result = await memoryCommand(args, {botsDir, dataDir, runner});
    // These tests cover the bot level; shared-memory.test.mjs covers the labels.
    return args[0] === 'find' ? {facts: result.facts.map(({fact}) => fact)} : result;
  };
  return {botsDir, folder, index, run, runner, createBot, forgetCalls};
}

test('the bot adds and finds a fact without changing existing lines', sqliteTest, async t => {
  const {folder, index, run} = fixture(t);
  const initial = '# Memory\r\n\r\n- 2026-11-22 Keep the old fact.\r\n\r\nA note in prose.';
  writeFileSync(index, initial);
  const fact = 'Use the exporter helper.';
  assert.deepEqual(await run('add', fact), {fact, indexed: true});
  const generated = readFileSync(index, 'utf8');
  assert.ok(generated.startsWith(initial + '\r\n'));
  assert.match(generated, /- \d{4}-\d{2}-\d{2} Use the exporter helper\.\r\n$/);
  assert.deepEqual(await run('find', 'EXPORTER'), {facts: [fact]});
  assert.deepEqual(await run('find', 'old'), {facts: ['Keep the old fact.']});
  assert.deepEqual(await run('add', fact), {fact, indexed: true});
  assert.equal(readFileSync(index, 'utf8'), generated);
  assert.equal(readFileSync(join(folder, 'memory.db')).subarray(0, 16).toString(), 'SQLite format 3\0');
});

test('the bot forgets indexed facts through Orca and forgets database-only facts locally', sqliteTest, async t => {
  const {index, run, forgetCalls} = fixture(t);
  const legacy = '- 2026-10-01 Retire the old flag. · from: a bot chat';
  writeFileSync(index, `# Memory\n${legacy}\n- Keep this line.\n`);
  const longFact = 'Extra detail '.repeat(25).trim();
  assert.deepEqual(await run('add', longFact), {fact: longFact, indexed: false});
  assert.deepEqual(await run('forget', longFact), {fact: longFact, forgotten: true});
  assert.deepEqual(forgetCalls, []);
  assert.deepEqual(await run('forget', 'Retire the old flag.'), {fact: 'Retire the old flag.', forgotten: true});
  assert.deepEqual(forgetCalls, [legacy]);
  assert.equal(readFileSync(index, 'utf8'), '# Memory\n- Keep this line.\n');
  assert.deepEqual(await run('find'), {facts: ['Keep this line.']});
  assert.deepEqual(await run('forget', 'Retire the old flag.'), {fact: 'Retire the old flag.', forgotten: false});
});

test('a native removal stays out of the index and a later Brain forget clears the stored fact', sqliteTest, async t => {
  const {index, run, runner, forgetCalls} = fixture(t);
  const fact = 'The old export ran twice.';
  await run('add', fact);
  const line = readFileSync(index, 'utf8').trimEnd();
  await runner(['bot', 'memory', 'forget', '--fact', line, '--environment', 'local', '--json']);
  await run('add', 'Use the new export.');
  assert.doesNotMatch(readFileSync(index, 'utf8'), /old export/);
  assert.deepEqual(await run('forget', fact), {fact, forgotten: true});
  assert.deepEqual(forgetCalls, [line, line]);
  assert.deepEqual(await run('find', 'old export'), {facts: []});
});

test('a native forget failure preserves the stored fact and its index line', sqliteTest, async t => {
  const {botsDir, index, run, runner} = fixture(t);
  const fact = 'The exporter is shared.';
  await run('add', fact);
  const before = readFileSync(index, 'utf8');
  const offline = async args => {
    if (args[1] === 'list') return runner(args);
    throw Error('Orca is offline');
  };
  await assert.rejects(memoryCommand(['forget', fact], {botsDir, runner: offline}), /Orca is offline/);
  assert.equal(readFileSync(index, 'utf8'), before);
  assert.deepEqual(await run('find'), {facts: [fact]});
  assert.deepEqual(await run('forget', fact), {fact, forgotten: true});
});

test('only the owning Home Chat can write and each bot has its own store', sqliteTest, async t => {
  const {botsDir, createBot, folder, run} = fixture(t);
  const second = createBot('second');
  const bot = (id, self, home) => ({id, self, chats: {current: {home}}});
  const runAs = bots => async (...args) => {
    const result = await memoryCommand(args, {botsDir, dataDir: join(botsDir, 'shared'),
      runner: async () => ({ok: true, result: {bots}})});
    return args[0] === 'find' ? {facts: result.facts.map(({fact}) => fact)} : result;
  };
  const worker = runAs([bot('chief-id', false, false), bot('second-id', false, false)]);
  const otherChat = runAs([bot('chief-id', true, false)]);
  await assert.rejects(worker('add', 'A suggestion.'), /owning Orca bot/);
  await assert.rejects(otherChat('add', 'A suggestion.'), /Home Chat/);
  assert.equal(existsSync(join(folder, 'memory.db')), false);
  const runSecond = runAs([bot('chief-id', false, false), bot('second-id', true, true)]);
  await runSecond('add', 'Second bot fact.');
  await run('add', 'Chief bot fact.');
  assert.deepEqual(await run('find'), {facts: ['Chief bot fact.']});
  assert.deepEqual(await runSecond('find'), {facts: ['Second bot fact.']});
  assert.equal(existsSync(join(second, 'memory.db')), true);
  assert.equal(existsSync(join(botsDir, 'memory.db')), false);
  await assert.rejects(runSecond('add', '--bot', 'chief'), /Usage/);
  rmSync(join(second, 'MEMORY.md'));
  symlinkSync(join(folder, 'MEMORY.md'), join(second, 'MEMORY.md'));
  await assert.rejects(runSecond('add', 'Crossed bot folders.'), /regular file/);
  assert.deepEqual(await run('find'), {facts: ['Chief bot fact.']});
});

test('a full index preserves old facts and promotes a waiting fact when Orca forgets a line', sqliteTest, async t => {
  const {index, run} = fixture(t);
  const lines = Array.from({length: 12}, (_, i) => `- Existing fact ${i}.\n`);
  const before = '# Memory\n\n' + lines.join('');
  writeFileSync(index, before);
  assert.deepEqual(await run('add', 'Next index fact.'), {fact: 'Next index fact.', indexed: false});
  assert.equal(readFileSync(index, 'utf8'), before);
  assert.deepEqual(await run('find', 'next index'), {facts: ['Next index fact.']});
  await run('forget', 'Existing fact 0.');
  const after = readFileSync(index, 'utf8');
  assert.ok(after.startsWith('# Memory\n\n' + lines.slice(1).join('')));
  assert.doesNotMatch(after, /Existing fact 0/);
  assert.match(after, /- \d{4}-\d{2}-\d{2} Next index fact\.\n$/);
});

test('two writers serialize database changes and index generation', sqliteTest, async t => {
  const {botsDir, folder, index, run} = fixture(t);
  const lock = new DatabaseSync(join(folder, 'memory.db'));
  lock.exec('BEGIN IMMEDIATE');
  const script = `
    import {memoryCommand} from './src/memory.mjs';
    const [botsDir, fact] = process.argv.slice(1);
    const runner = async () => ({ok: true, result: {bots: [{id: 'chief-id', self: true, chats: {current: {home: true}}}]}});
    console.log(JSON.stringify(await memoryCommand(['add', fact], {botsDir, runner})));
  `;
  const children = [];
  const facts = ['Writer A added a fact.', 'Writer B added a fact.'];
  const writes = Promise.all(facts.map(fact => new Promise(resolve => {
    const child = execFile(process.execPath, ['--input-type=module', '-e', script, botsDir, fact], {timeout: 10000},
      (error, stdout) => resolve({error, stdout}));
    children.push(child);
  })));
  try {
    await delay(250);
    assert.deepEqual(children.map(child => child.exitCode), [null, null]);
  } finally {
    lock.close();
    await writes;
  }
  for (const [i, {error, stdout}] of (await writes).entries()) {
    assert.ifError(error);
    assert.deepEqual(JSON.parse(stdout), {fact: facts[i], indexed: true});
  }
  assert.deepEqual((await run('find')).facts.sort(), facts);
  const lines = readFileSync(index, 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 2);
  for (const fact of facts) assert.ok(lines.some(line => line.endsWith(fact)));
});

test('the memory CLI works without a configuration file', () => {
  const help = spawnSync(process.execPath, ['src/cli.mjs', 'memory', '--help'], {encoding: 'utf8'});
  assert.equal(help.status, 0, help.stderr);
  assert.match(JSON.parse(help.stdout).usage, /memory add <fact>.*memory find.*memory forget <fact>/);
});
