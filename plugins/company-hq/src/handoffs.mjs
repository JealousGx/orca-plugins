import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {validateHandoff} from './context.mjs';
import {openDatabase} from './sqlite.mjs';

// taskId and dispatchId stay null until the pick's worker is attached.
const schema = `
  CREATE TABLE IF NOT EXISTS worker_handoffs (
    pickId TEXT PRIMARY KEY NOT NULL,
    taskId TEXT,
    dispatchId TEXT UNIQUE,
    modelId TEXT NOT NULL,
    note TEXT,
    report TEXT
  ) STRICT
`;
const missingPick = 'Handoff requires a pick reserved or attached in the ledger';

function databasePath(store) {
  const path = join(dirname(store.path), 'brain.db');
  if (path === store.path) throw Error('brain.db must be separate from the JSON ledger');
  return path;
}

const lookup = (db, pickId) => db.prepare('SELECT * FROM worker_handoffs WHERE pickId = ?').get(pickId);
const linkOf = ({pickId, taskId, dispatchId, modelId}) => ({pickId, taskId: taskId ?? null, dispatchId: dispatchId ?? null, modelId});
const isAttached = record => record.status === 'dispatched' || record.settledFrom === 'dispatched';

// A note may be saved while its pick is only reserved, since it is the brief the worker starts from.
// A report comes after the worker has run, so it needs an attached pick.
function pickLink(record, kind) {
  if (record.source !== 'pick' || record.kind !== 'worker') throw Error(missingPick);
  if (isAttached(record) && record.dispatchId) {
    return linkOf({pickId: record.id, taskId: record.taskId, dispatchId: record.dispatchId, modelId: record.modelId});
  }
  if (kind === 'note' && record.status === 'reserved') return linkOf({pickId: record.id, modelId: record.modelId});
  throw Error(kind === 'note' ? 'Handoff note requires a reserved or attached pick' : 'Handoff report requires an attached pick');
}

// Earlier builds required a task and a dispatch on every row. Rebuild such a table in place, keeping its rows.
function ensureSchema(db) {
  const columns = db.prepare('PRAGMA table_info(worker_handoffs)').all();
  if (columns.some(column => ['taskId', 'dispatchId'].includes(column.name) && column.notnull === 1)) {
    db.exec(`
      ALTER TABLE worker_handoffs RENAME TO worker_handoffs_legacy;
      ${schema};
      INSERT INTO worker_handoffs (pickId, taskId, dispatchId, modelId, note, report)
        SELECT pickId, taskId, dispatchId, modelId, note, report FROM worker_handoffs_legacy;
      DROP TABLE worker_handoffs_legacy;
    `);
  }
  db.exec(schema);
}

// The stored link wins where it is set. A row saved before attach takes the ledger's dispatch.
function mergeLink(row, pick) {
  if (!row) return pick;
  const stored = linkOf(row);
  if (!pick) return stored;
  const agrees = (saved, now) => saved === null || saved === now;
  if (stored.modelId !== pick.modelId || !agrees(stored.taskId, pick.taskId) || !agrees(stored.dispatchId, pick.dispatchId)) {
    throw Error('Saved worker does not match the attached pick');
  }
  return pick;
}

export async function saveHandoff({store, pickId, kind, input}) {
  const document = validateHandoff(kind, input);
  const path = databasePath(store);
  const record = store.snapshot().records.find(r => r.id === pickId);
  const pick = record ? pickLink(record, kind) : undefined;
  if (!pick && !existsSync(path)) throw Error(missingPick);
  const db = await openDatabase(path, {command: 'Handoff'});
  try {
    // Take the SQLite writer lock before reading either slot so concurrent saves cannot lose data.
    db.exec('BEGIN IMMEDIATE');
    ensureSchema(db);
    const row = lookup(db, pickId);
    const link = mergeLink(row, pick);
    if (!link) throw Error(missingPick);
    const saved = row?.[kind];
    if (saved && !isDeepStrictEqual(JSON.parse(saved), document)) {
      throw Error(`A different handoff ${kind} is already saved for this pick`);
    }
    // One upsert saves the document and records the dispatch once the pick has one.
    const payload = JSON.stringify(document);
    db.prepare(`
      INSERT INTO worker_handoffs (pickId, taskId, dispatchId, modelId, note, report)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (pickId) DO UPDATE SET
        taskId = coalesce(excluded.taskId, worker_handoffs.taskId),
        dispatchId = coalesce(excluded.dispatchId, worker_handoffs.dispatchId),
        note = coalesce(excluded.note, worker_handoffs.note),
        report = coalesce(excluded.report, worker_handoffs.report)
    `).run(link.pickId, link.taskId, link.dispatchId, link.modelId,
      kind === 'note' ? payload : null, kind === 'report' ? payload : null);
    db.exec('COMMIT');
    return {...link, [kind]: document};
  } finally {
    // Closing also rolls back any uncommitted transaction.
    db.close();
  }
}

// Called once a pick's worker is attached, so a note saved before the start stays linked after rollover.
export async function linkHandoff({store, pickId}) {
  const path = databasePath(store);
  if (!existsSync(path)) return;
  const record = store.snapshot().records.find(r => r.id === pickId);
  if (!record || !isAttached(record) || !record.dispatchId) return;
  const db = await openDatabase(path, {command: 'Handoff'});
  try {
    db.exec('BEGIN IMMEDIATE');
    ensureSchema(db);
    db.prepare('UPDATE worker_handoffs SET taskId = ?, dispatchId = ? WHERE pickId = ? AND dispatchId IS NULL')
      .run(record.taskId, record.dispatchId, pickId);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

export async function readHandoff({store, pickId, kind}) {
  const path = databasePath(store);
  const missing = `No saved handoff ${kind} for this pick`;
  if (!existsSync(path)) throw Error(missing);
  const db = await openDatabase(path, {command: 'Handoff', readOnly: true});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'worker_handoffs' AND type = 'table'").get()) {
      throw Error(missing);
    }
    const row = lookup(db, pickId);
    if (!row?.[kind]) throw Error(missing);
    return {...linkOf(row), [kind]: JSON.parse(row[kind])};
  } finally {
    db.close();
  }
}
