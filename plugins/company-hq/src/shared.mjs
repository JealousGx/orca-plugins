// Storage shared by bots: one SQLite file per project and one for the company, outside every repository.
import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {repositoryAt} from './repo-lock.mjs';
import {orca} from './runtime.mjs';
import {openDatabase} from './sqlite.mjs';

export const orcaOptions = ['--environment', 'local', '--json'];
export const defaultDataDir = () => join(homedir(), '.orca', 'bot-brain');

export function fileExists(path) {
  const stat = lstatSync(path, {throwIfNoEntry: false});
  if (stat && !stat.isFile()) throw Error(`Expected a regular file at ${path}`);
  return Boolean(stat);
}

// The calling bot according to Orca, or undefined for a session that is not a bot's, such as a worker.
export async function callingBot(runner = orca) {
  const response = await runner(['bot', 'list', ...orcaOptions]);
  const bots = response.result?.bots;
  const self = bots?.filter(bot => bot.self === true) ?? [];
  if (response.ok !== true || !Array.isArray(bots) || self.length > 1 ||
      (self.length === 1 && (typeof self[0].id !== 'string' || !self[0].id))) {
    throw Error('Run memory commands from the owning Orca bot’s chat');
  }
  return self[0];
}

// Orca also recognizes sessions in a bot's workspace. Require its Home Chat for writes.
export function requireHomeChat(bot) {
  if (!bot) throw Error('Run memory commands from the owning Orca bot’s chat');
  if (bot.chats?.current?.home !== true) throw Error('Run memory writes from the owning Orca bot’s Home Chat');
  return bot;
}

export const botName = bot => typeof bot.name === 'string' && bot.name ? bot.name : bot.id;

// Linked worktrees share a Git directory, and clones of a hosted repository share its origin.
export function projectStore(dataDir, path) {
  const {origin, commonDir} = repositoryAt(path);
  const key = origin ?? commonDir;
  const name = basename(!origin && basename(key) === '.git' ? dirname(key) : key).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return {key, path: join(resolve(dataDir), 'projects', `${name}-${hash}.db`)};
}

// BEGIN IMMEDIATE takes the write lock first, so concurrent writers wait their turn.
export async function writeStore(path, schema, write) {
  fileExists(path);
  const db = await openDatabase(path, {command: 'Memory'});
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    const result = write(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

// Reading never creates a store. A missing file or table reads as empty.
export async function readStore(path, table, read) {
  if (!fileExists(path)) return [];
  const db = await openDatabase(path, {command: 'Memory', readOnly: true});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'").get(table)) return [];
    return read(db);
  } finally {
    db.close();
  }
}

// Shared stores are readable by every bot and worker, so refuse text that looks like a credential.
const secretPatterns = [
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{30,}/, /\bsk-[A-Za-z0-9_-]{20,}/,
  /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{16,}/, /\bAKIA[A-Z0-9]{16}\b/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/i,
];
export function refuseSecrets(...texts) {
  if (texts.some(text => typeof text === 'string' && secretPatterns.some(p => p.test(text)))) {
    throw Error('Refused: this looks like a secret. Shared memory is readable by every bot; keep secrets in a secret manager');
  }
}
