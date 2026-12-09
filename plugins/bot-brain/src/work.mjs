// The per-project record of every ask, kept in the same SQLite file as the project's facts.
import {parseArgs} from 'node:util';
import {botName, callingBot, refuseSecrets, defaultDataDir, projectStore, readStore, requireHomeChat, writeStore} from './shared.mjs';

const states = ['finished', 'reviewed', 'tested', 'merged', 'live'];
const usage = [
  'Usage: work add [--by <who asked>] [--at <date>] [--link <url>]... <ask>',
  `work update <id> [${states.map(s => `--${s} <evidence>`).join('] [')}] [--at <date>] [--undo <state>]... [--link <url>]...`,
  'work list [--id <id>] [--link <url>]',
  'work open',
  'Every command takes --repo <path>; the default is the current folder.',
].join(' | ');
const options = {
  add: ['repo', 'by', 'at', 'link'],
  update: ['repo', 'at', 'link', 'undo', ...states],
  list: ['repo', 'id', 'link'],
  open: ['repo'],
};
const schema = `
  CREATE TABLE IF NOT EXISTS work_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ask TEXT NOT NULL,
    asked_at TEXT NOT NULL,
    asked_by TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    ${states.map(s => `${s}_evidence TEXT, ${s}_at TEXT, ${s}_by TEXT`).join(',\n    ')}
  ) STRICT;
  CREATE TABLE IF NOT EXISTS work_links (
    work_id INTEGER NOT NULL REFERENCES work_items (id),
    url TEXT NOT NULL,
    UNIQUE (work_id, url)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS work_history (
    work_id INTEGER NOT NULL REFERENCES work_items (id),
    state TEXT NOT NULL,
    evidence TEXT,
    at TEXT NOT NULL,
    by TEXT NOT NULL
  ) STRICT
`;

function checkLink(url) {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/[1-9]\d*$/.test(url)) {
    throw Error(`Expected a GitHub issue or pull request URL: ${url}`);
  }
  return url;
}

function checkDate(value) {
  if (value === undefined) return new Date().toISOString();
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(value) || Number.isNaN(Date.parse(value)) ||
      // Date.parse rolls 30 February into March.
      !new Date(Date.parse(value.slice(0, 10)) || 0).toISOString().startsWith(value.slice(0, 10))) {
    throw Error(`Expected --at as YYYY-MM-DD or an ISO time with a zone: ${value}`);
  }
  return value;
}

const checkId = value => {
  if (!/^[1-9]\d{0,14}$/.test(value ?? '')) throw Error(usage);
  return Number(value);
};

function toItem(db, row) {
  const item = {id: row.id, ask: row.ask, askedAt: row.asked_at, askedBy: row.asked_by, recordedBy: row.recorded_by};
  for (const s of states) {
    item[s] = row[`${s}_at`] === null ? null : {evidence: row[`${s}_evidence`], at: row[`${s}_at`], by: row[`${s}_by`]};
  }
  item.open = states.filter(s => !item[s]);
  item.links = db.prepare('SELECT url FROM work_links WHERE work_id = ? ORDER BY rowid').all(row.id).map(link => link.url);
  return item;
}

const getItem = (db, id) => {
  const row = db.prepare('SELECT * FROM work_items WHERE id = ?').get(id);
  if (!row) throw Error(`No work item ${id} in this project`);
  return toItem(db, row);
};

function addLinks(db, id, links) {
  const insert = db.prepare('INSERT INTO work_links (work_id, url) VALUES (?, ?) ON CONFLICT DO NOTHING');
  for (const url of links) insert.run(id, url);
}

export async function workCommand(args, {dataDir = defaultDataDir(), cwd = process.cwd(), runner} = {}) {
  const [command, ...rest] = args;
  if (args.length === 0 || (args.length === 1 && command === '--help')) return {usage};
  if (!Object.hasOwn(options, command)) throw Error(usage);
  const {values, positionals} = parseArgs({args: rest, allowPositionals: true, options: Object.fromEntries(
    options[command].map(name => [name, {type: 'string', multiple: name === 'link' || name === 'undo'}]))});
  if (positionals.length !== (command === 'add' || command === 'update' ? 1 : 0)) throw Error(usage);
  const links = (values.link ?? []).map(checkLink);
  const store = () => projectStore(dataDir, values.repo ?? cwd).path;

  if (command === 'list' || command === 'open') {
    const id = values.id === undefined ? undefined : checkId(values.id);
    const items = await readStore(store(), 'work_items', db => {
      let found = db.prepare('SELECT * FROM work_items ORDER BY id').all().map(row => toItem(db, row));
      if (command === 'open') found = found.filter(item => item.open.length);
      if (links.length) found = found.filter(item => links.some(url => item.links.includes(url)));
      if (id !== undefined) {
        found = found.filter(item => item.id === id).map(item => ({...item,
          history: db.prepare('SELECT state, evidence, at, by FROM work_history WHERE work_id = ? ORDER BY rowid')
            .all(id).map(entry => ({...entry}))}));
      }
      return found;
    });
    return {items};
  }

  const at = checkDate(values.at);
  if (command === 'add') {
    const ask = positionals[0].trim();
    if (!ask || ask.includes('\0') || (values.by !== undefined && !values.by.trim())) throw Error(usage);
    refuseSecrets(ask, values.by);
    const path = store();
    const name = botName(requireHomeChat(await callingBot(runner)));
    return writeStore(path, schema, db => {
      const {lastInsertRowid} = db.prepare('INSERT INTO work_items (ask, asked_at, asked_by, recorded_by) VALUES (?, ?, ?, ?)')
        .run(ask, at, values.by?.trim() ?? name, name);
      addLinks(db, lastInsertRowid, links);
      return {item: getItem(db, Number(lastInsertRowid))};
    });
  }

  const id = checkId(positionals[0]);
  const undo = values.undo ?? [];
  const done = states.filter(s => values[s] !== undefined);
  if (!(done.length || undo.length || links.length) || done.some(s => !values[s].trim() || undo.includes(s)) ||
      undo.some(s => !states.includes(s))) throw Error(usage);
  refuseSecrets(...done.map(s => values[s]));
  const path = store();
  const name = botName(requireHomeChat(await callingBot(runner)));
  return writeStore(path, schema, db => {
    getItem(db, id);
    const history = db.prepare('INSERT INTO work_history (work_id, state, evidence, at, by) VALUES (?, ?, ?, ?, ?)');
    for (const state of [...done, ...undo]) {
      // state is one of the fixed names above, so it is safe to place in the statement.
      const evidence = values[state]?.trim() ?? null;
      db.prepare(`UPDATE work_items SET ${state}_evidence = ?, ${state}_at = ?, ${state}_by = ? WHERE id = ?`)
        .run(evidence, evidence && at, evidence && name, id);
      history.run(id, state, evidence, at, name);
    }
    addLinks(db, id, links);
    return {item: getItem(db, id)};
  });
}
