import {closeSync, mkdirSync, openSync} from 'node:fs';
import {dirname} from 'node:path';

export async function openDatabase(path, {command, readOnly = false}) {
  const {DatabaseSync} = await import('node:sqlite').catch(error => {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
    throw Error(`${command} commands require Node.js 22.13 or newer with node:sqlite`);
  });
  if (!readOnly) {
    mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path, {readOnly});
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}
