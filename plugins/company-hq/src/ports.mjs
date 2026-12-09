import {realpathSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {openDatabase} from './sqlite.mjs';

// Each live workspace holds one number from 1 to 99. Its port is base + number.
const maxNumber = 99;
const minBase = 1024;
const maxBase = 65535 - maxNumber;
const usage = 'Usage: port <base port> <workspace path>';
const schema = `
  CREATE TABLE IF NOT EXISTS workspace_ports (
    number INTEGER PRIMARY KEY CHECK (number BETWEEN 1 AND ${maxNumber}),
    path TEXT UNIQUE NOT NULL
  ) STRICT
`;

// Only a folder the system reports as missing frees its number. Any other error keeps the number.
function isGone(path) {
  try { return !statSync(path).isDirectory(); }
  catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR'; }
}

function workspaceFolder(input) {
  let path;
  try { path = realpathSync(resolve(input)); }
  catch { throw Error(`Workspace folder not found: ${input}`); }
  if (!statSync(path).isDirectory()) throw Error(`Workspace is not a folder: ${input}`);
  return path;
}

function assignNumber(db, workspace) {
  const numbers = new Map();
  for (const {number, path} of db.prepare('SELECT number, path FROM workspace_ports').all()) {
    if (isGone(path)) db.prepare('DELETE FROM workspace_ports WHERE number = ?').run(number);
    else numbers.set(path, number);
  }
  if (numbers.has(workspace)) return numbers.get(workspace);
  const taken = new Set(numbers.values());
  let number = 1;
  while (taken.has(number)) number++;
  if (number > maxNumber) throw Error(`No free workspace number from 1 to ${maxNumber}`);
  db.prepare('INSERT INTO workspace_ports (number, path) VALUES (?, ?)').run(number, workspace);
  return number;
}

export async function portCommand(args, {dbPath = join(homedir(), '.orca', 'bot-brain', 'ports.db')} = {}) {
  const [baseText, input, ...rest] = args;
  if (!/^\d+$/.test(baseText ?? '') || !input || rest.length) throw Error(usage);
  const base = Number(baseText);
  if (base < minBase || base > maxBase) throw Error(`Base port must be from ${minBase} to ${maxBase}`);
  const workspace = workspaceFolder(input);
  const db = await openDatabase(dbPath, {command: 'Port'});
  try {
    // The writer lock is taken before reading, so simultaneous calls cannot both claim one number.
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    const number = assignNumber(db, workspace);
    db.exec('COMMIT');
    return base + number;
  } finally {
    // Closing also rolls back an uncommitted transaction.
    db.close();
  }
}
