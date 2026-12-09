import {appendFileSync, lstatSync, readdirSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {orca} from './runtime.mjs';
import {botName, callingBot, defaultDataDir, fileExists, orcaOptions, projectStore, readStore, refuseSecrets, requireHomeChat,
  writeStore} from './shared.mjs';
import {openDatabase} from './sqlite.mjs';

const usage = 'Usage: memory add <fact> | memory find [query] | memory forget <fact>; ' +
  '--project [--repo <path>] or --company picks a shared level';
const indexLimit = 12;
const indexFactLength = 240;
const schema = `
  CREATE TABLE IF NOT EXISTS memory_facts (
    id INTEGER PRIMARY KEY,
    fact TEXT UNIQUE NOT NULL,
    index_line TEXT
  ) STRICT
`;
const sharedSchema = `
  CREATE TABLE IF NOT EXISTS shared_facts (
    id INTEGER PRIMARY KEY,
    fact TEXT UNIQUE NOT NULL,
    bot_id TEXT NOT NULL,
    bot_name TEXT NOT NULL,
    added_at TEXT NOT NULL
  ) STRICT
`;

function ownFolder(botsDir, bot) {
  const folders = readdirSync(botsDir, {withFileTypes: true}).filter(entry => entry.isDirectory())
    .map(entry => join(botsDir, entry.name));
  const matching = folders.filter(folder => {
    const metadata = join(folder, 'bot.json');
    if (!lstatSync(metadata, {throwIfNoEntry: false})?.isFile()) return false;
    try {
      return JSON.parse(readFileSync(metadata, 'utf8'))?.id === bot.id;
    } catch (error) {
      if (error instanceof SyntaxError || error.code === 'ENOENT') return false;
      throw error;
    }
  });
  if (matching.length !== 1) throw Error('Could not identify a unique folder for this Orca bot');
  return matching[0];
}

const normalize = value => value.replace(/\s+/g, ' ').trim();

// Match Orca's one-line facts so the stored text can be passed back to native forget.
function factFromLine(line) {
  const trimmed = line.trim();
  if (!trimmed || /^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]+$)/.test(trimmed) ||
      trimmed === 'One line per fact, newest first. Longer notes go in memory/<topic>.md.') return null;
  const withoutBullet = trimmed.replace(/^[-*]\s+/, '');
  const text = withoutBullet.replace(/^\d{4}-\d{2}-\d{2}(?:\s*[:–—-]\s*|\s+)/, '');
  const source = text.lastIndexOf(' · from: ');
  return normalize(source > 0 ? text.slice(0, source) : text) || null;
}

function readIndex(path) {
  const text = fileExists(path) ? readFileSync(path, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const facts = new Map();
  let fence;
  let factCount = 0;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (line.trim() === marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    } else if (!fence) {
      const fact = factFromLine(line);
      if (fact) {
        facts.set(fact, line);
        factCount++;
      }
    }
  }
  return {text, eol, facts, factCount, fence};
}

const indexLine = fact => `- ${new Date().toISOString().slice(0, 10)} ${fact}`;

function publishFacts(db, path, index) {
  const slots = indexLimit - index.factCount;
  if (slots <= 0 || index.fence) return;
  const mark = db.prepare('UPDATE memory_facts SET index_line = ? WHERE fact = ?');
  const unpublished = db.prepare('SELECT fact FROM memory_facts WHERE index_line IS NULL AND length(fact) <= ? ORDER BY id')
    .all(indexFactLength);
  const lines = [];
  for (const {fact} of unpublished) {
    const line = indexLine(fact);
    if (factFromLine(line) !== fact) continue;
    lines.push(line);
    mark.run(line, fact);
    if (lines.length === slots) break;
  }
  if (lines.length) {
    const separator = index.text && !index.text.endsWith('\n') ? index.eol : '';
    // Append only. Orca owns removals and can restore lines it sees edited or replaced.
    appendFileSync(path, separator + lines.join(index.eol) + index.eol, {mode: 0o600});
  }
}

async function forgetIndexLine(runner, line) {
  let response;
  try {
    response = await runner(['bot', 'memory', 'forget', '--fact', line, ...orcaOptions]);
  } catch (error) {
    // The Orca CLI returns its JSON error on stdout and exits nonzero.
    try { response = JSON.parse(error.stdout); } catch { throw error; }
    if (response?.ok !== false) throw error;
  }
  if (response?.ok === true && response.result?.forgot === true) return;
  const {code, message} = response?.error ?? {};
  if (code === 'invalid_argument' && message?.startsWith('No line in MEMORY.md states that fact.')) return;
  throw Error(message ?? 'Orca did not confirm memory forget');
}

async function forgetFact(db, path, value, runner) {
  const lookup = db.prepare('SELECT fact, index_line FROM memory_facts WHERE fact = ?');
  const saved = lookup.get(value) ?? lookup.get(factFromLine(value));
  if (!saved) return {fact: value, forgotten: false};
  const {fact, index_line: line} = saved;
  if (line) {
    await forgetIndexLine(runner, line);
    if (readIndex(path).facts.has(fact)) throw Error('Orca did not remove the fact from MEMORY.md');
  }
  db.prepare('DELETE FROM memory_facts WHERE fact = ?').run(fact);
  publishFacts(db, path, readIndex(path));
  return {fact, forgotten: true};
}

async function findFacts(database, index, query) {
  const facts = new Set(index.facts.keys());
  if (fileExists(database)) {
    const db = await openDatabase(database, {command: 'Memory', readOnly: true});
    try {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_facts' AND type = 'table'").get()) {
        for (const {fact} of db.prepare('SELECT fact FROM memory_facts ORDER BY id').iterate()) facts.add(fact);
      }
    } finally {
      db.close();
    }
  }
  return [...facts].filter(fact => matches(fact, query)).map(fact => ({level: 'bot', fact}));
}

const matches = (fact, query) => fact.toLowerCase().includes(query.toLowerCase());

async function findShared(level, path, query) {
  const rows = await readStore(path, 'shared_facts',
    db => db.prepare('SELECT fact, bot_name, added_at FROM shared_facts ORDER BY id').all());
  return rows.filter(row => matches(row.fact, query))
    .map(row => ({level, fact: row.fact, addedBy: row.bot_name, addedAt: row.added_at}));
}

function writeShared(command, level, path, fact, bot) {
  return writeStore(path, sharedSchema, db => {
    const lookup = db.prepare('SELECT bot_id, bot_name, added_at FROM shared_facts WHERE fact = ?');
    if (command === 'add') {
      db.prepare('INSERT INTO shared_facts (fact, bot_id, bot_name, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (fact) DO NOTHING')
        .run(fact, bot.id, botName(bot), new Date().toISOString());
      const saved = lookup.get(fact);
      return {level, fact, addedBy: saved.bot_name, addedAt: saved.added_at};
    }
    const saved = lookup.get(fact);
    if (!saved) return {level, fact, forgotten: false};
    if (saved.bot_id !== bot.id) throw Error(`Only ${saved.bot_name}, the bot that added this fact, may forget it`);
    db.prepare('DELETE FROM shared_facts WHERE fact = ?').run(fact);
    return {level, fact, forgotten: true};
  });
}

function parseLevel(args) {
  const rest = [];
  const levels = new Set();
  let repo;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project' || args[i] === '--company') levels.add(args[i].slice(2));
    else if (args[i] === '--repo') {
      if (repo !== undefined || !args[i + 1]) throw Error(usage);
      repo = args[++i];
    } else rest.push(args[i]);
  }
  if (levels.size > 1) throw Error(usage);
  return {level: [...levels][0], repo, rest};
}

export async function memoryCommand(args, {botsDir = join(homedir(), '.orca', 'bots'), dataDir = defaultDataDir(),
  cwd = process.cwd(), runner = orca} = {}) {
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) return {usage};
  const [command, ...options] = args;
  const {level, repo, rest: [input, ...extra]} = parseLevel(options);
  const value = normalize(input ?? '');
  // --repo names the project, so it only goes with --project or an all-level find.
  if (!['add', 'find', 'forget'].includes(command) || extra.length || /[\0\r\n\u2028\u2029]/.test(input ?? '') ||
      (command !== 'find' && !value) || (repo !== undefined && level !== 'project' && (level || command !== 'find'))) {
    throw Error(usage);
  }
  const company = () => join(dataDir, 'company.db');
  const project = () => projectStore(dataDir, repo ?? cwd).path;

  if (level) {
    const path = level === 'company' ? company() : project();
    if (command === 'find') return {searched: [level], facts: await findShared(level, path, value)};
    if (command === 'add') refuseSecrets(value);
    return writeShared(command, level, path, value, requireHomeChat(await callingBot(runner)));
  }

  const bot = await callingBot(runner);
  if (command === 'find') {
    const searched = [];
    const facts = [];
    // A worker has no bot memory of its own, but may read what is shared.
    if (bot) {
      const folder = ownFolder(botsDir, bot);
      searched.push('bot');
      facts.push(...await findFacts(join(folder, 'memory.db'), readIndex(join(folder, 'MEMORY.md')), value));
    }
    let path;
    try {
      path = project();
    } catch (error) {
      // A bot's Home Chat folder is not a checkout.
      if (repo !== undefined || !error.message.startsWith('Expected a local Git checkout')) throw error;
    }
    if (path) {
      searched.push('project');
      facts.push(...await findShared('project', path, value));
    }
    searched.push('company');
    facts.push(...await findShared('company', company(), value));
    return {searched, facts};
  }

  const folder = ownFolder(botsDir, requireHomeChat(bot));
  const path = join(folder, 'MEMORY.md');
  const database = join(folder, 'memory.db');
  fileExists(database);
  const db = await openDatabase(database, {command: 'Memory'});
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    const index = readIndex(path);
    const importFact = db.prepare(`
      INSERT INTO memory_facts (fact, index_line) VALUES (?, ?)
      ON CONFLICT (fact) DO UPDATE SET index_line = excluded.index_line
    `);
    for (const [fact, line] of index.facts) importFact.run(fact, line);

    let result;
    if (command === 'add') {
      db.prepare('INSERT INTO memory_facts (fact) VALUES (?) ON CONFLICT (fact) DO NOTHING').run(value);
      publishFacts(db, path, index);
      result = {fact: value, indexed: readIndex(path).facts.has(value)};
    } else {
      result = await forgetFact(db, path, value, runner);
    }
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
