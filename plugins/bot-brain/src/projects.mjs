// The company's project list: one row per project, kept in company.db beside company memory. Every bot can read it.
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {parseArgs} from 'node:util';
import {botName, callingBot, defaultDataDir, refuseSecrets, readStore, requireHomeChat, writeStore} from './shared.mjs';

const fields = ['repo', 'manager', 'priority', 'state'];
const commands = {add: fields, update: fields, list: [], seed: []};
const usage = 'Usage: projects add <project> | projects update <project> | projects list | projects seed; ' +
  'add and update take [--repo <absolute path>] [--manager <name>] [--priority top] [--state <text>]; an empty value clears a field';
const schema = `
  CREATE TABLE IF NOT EXISTS company_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT UNIQUE NOT NULL,
    repo TEXT,
    manager TEXT,
    priority TEXT,
    state TEXT,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT
`;

// PROJECTS.md rows that describe the same work as portfolio repositories. Each row's status is added to those
// repositories' state, so the repository entries carry it and no duplicate entry is made.
const rowRepositories = new Map([
  ['Example Game', ['games/example-game']],
]);

const now = () => new Date().toISOString();
const blankToNull = value => value === '' ? null : value;

function oneLine(value, label) {
  if (typeof value !== 'string' || /[\0\r\n\u2028\u2029]/.test(value)) throw Error(`${label} must be one line of text`);
  return value.trim();
}

// Only the fields the caller gave. An empty value clears the field.
function fieldValues(values) {
  const out = {};
  if (values.repo !== undefined) {
    const repo = oneLine(values.repo, '--repo');
    if (repo && !isAbsolute(repo)) throw Error('--repo needs an absolute path');
    out.repo = blankToNull(repo);
  }
  if (values.manager !== undefined) out.manager = blankToNull(oneLine(values.manager, '--manager'));
  if (values.priority !== undefined) {
    const priority = values.priority.trim();
    if (priority !== '' && priority !== 'top') throw Error('--priority is top, or empty for not ranked');
    out.priority = blankToNull(priority);
  }
  if (values.state !== undefined) out.state = blankToNull(oneLine(values.state, '--state'));
  refuseSecrets(out.manager, out.state);
  return out;
}

const view = row => ({project: row.project, repo: row.repo, manager: row.manager, priority: row.priority, state: row.state});
const getRow = (db, project) => db.prepare('SELECT * FROM company_projects WHERE project = ?').get(project);

// Rows of the first Markdown table whose header has every wanted column, keyed by header text. Bold markers are dropped.
function cells(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  return trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.replace(/\*\*/g, '').trim());
}

function tableRows(text, label, wanted) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line, i) => {
    const header = cells(line);
    return header && wanted.every(name => header.includes(name)) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '');
  });
  if (start < 0) throw Error(`${label}: no table with the columns ${wanted.join(', ')}`);
  const header = cells(lines[start]);
  const rows = [];
  for (const line of lines.slice(start + 2)) {
    const row = cells(line);
    if (!row) break;
    if (row.length !== header.length) throw Error(`${label}: a row has ${row.length} cells, expected ${header.length}: ${line}`);
    rows.push(Object.fromEntries(header.map((name, i) => [name, row[i]])));
  }
  return rows;
}

const readText = (path, label) => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw Error(`Cannot read the ${label} at ${path}: ${error.code ?? error.message}`);
  }
};

// Builds every seed entry before anything is written, so a bad source writes nothing.
function seedEntries(sources) {
  const portfolio = tableRows(readText(sources.portfolio, 'portfolio list'), 'portfolio list',
    ['Project', 'Manager', 'Priority', 'State']);
  const rows = tableRows(readText(sources.projects, 'PROJECTS.md'), 'PROJECTS.md', ['Project', 'Status']);
  const repositories = new Map();
  for (const row of portfolio) {
    if (repositories.has(row.Project)) throw Error(`portfolio list: ${row.Project} appears twice`);
    repositories.set(row.Project, {
      project: row.Project,
      repo: join(sources.repositories, row.Project),
      manager: blankToNull(row.Manager === 'none found' ? '' : row.Manager),
      // The portfolio list ranks the owner's priority projects 1, 2 or 3 and leaves the rest not ranked.
      priority: /^\d+$/.test(row.Priority) ? 'top' : null,
      state: row.State,
    });
  }
  const statuses = new Map(rows.map(row => [row.Project, row.Status]));
  for (const [name, keys] of rowRepositories) {
    if (!statuses.has(name)) continue;
    for (const key of keys) {
      const entry = repositories.get(key);
      if (!entry) throw Error(`PROJECTS.md row "${name}" names ${key}, which the portfolio list does not have`);
      entry.state = [entry.state, `PROJECTS.md: ${statuses.get(name)}`].filter(Boolean).join('; ');
    }
  }
  const unmatched = rows.filter(row => !rowRepositories.has(row.Project)).map(row => ({
    project: row.Project, repo: null, manager: null, priority: null, state: row.Status,
  }));
  const entries = [...repositories.values(), ...unmatched];
  refuseSecrets(...entries.flatMap(entry => [entry.manager, entry.state]));
  return entries;
}

function seed(path, sources) {
  const entries = seedEntries(sources);
  return writeStore(path, schema, db => {
    const insert = db.prepare(`INSERT INTO company_projects (project, repo, manager, priority, state, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, 'seed', ?) ON CONFLICT (project) DO NOTHING`);
    const at = now();
    let added = 0;
    for (const entry of entries) {
      added += insert.run(entry.project, entry.repo, entry.manager, entry.priority, entry.state, at).changes;
    }
    // Rows already present are left exactly as they are, including any a bot has since changed.
    return {status: 'seeded', added, kept: entries.length - added, total: entries.length};
  });
}

export async function projectsCommand(args, {dataDir = defaultDataDir(), runner, homeDir = homedir(), sources} = {}) {
  const [command, ...rest] = args;
  if (args.length === 0 || (args.length === 1 && command === '--help')) return {usage};
  if (!Object.hasOwn(commands, command)) throw Error(usage);
  const path = join(dataDir, 'company.db');
  const paths = sources ?? {
    projects: join(homeDir, 'Projects', 'PROJECTS.md'),
    portfolio: join(homeDir, '.orca', 'bots', 'project-manager', 'projects.md'),
    repositories: join(homeDir, 'Projects'),
  };

  if (command === 'list') {
    if (rest.length) throw Error(usage);
    const projects = await readStore(path, 'company_projects', db => db.prepare(`SELECT * FROM company_projects
      ORDER BY CASE WHEN priority = 'top' THEN 0 ELSE 1 END, id`).all().map(view));
    return {projects};
  }
  if (command === 'seed') {
    if (rest.length) throw Error(usage);
    return seed(path, paths);
  }

  let parsed;
  try {
    parsed = parseArgs({args: rest, allowPositionals: true, strict: true, options: Object.fromEntries(
      commands[command].map(name => [name, {type: 'string'}]))});
  } catch {
    throw Error(usage);
  }
  const {values, positionals} = parsed;
  if (positionals.length !== 1) throw Error(usage);
  const project = oneLine(positionals[0], 'Project');
  if (!project) throw Error(usage);
  const changes = fieldValues(values);
  if (command === 'update' && !Object.keys(changes).length) throw Error(usage);
  const who = botName(requireHomeChat(await callingBot(runner)));

  return writeStore(path, schema, db => {
    if (command === 'add') {
      if (getRow(db, project)) throw Error(`${project} is already in the project list; use projects update`);
      db.prepare(`INSERT INTO company_projects (project, repo, manager, priority, state, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(project, changes.repo ?? null, changes.manager ?? null, changes.priority ?? null,
        changes.state ?? null, who, now());
      return {status: 'added', project: view(getRow(db, project))};
    }
    if (!getRow(db, project)) throw Error(`${project} is not in the project list; use projects add`);
    // The column names come from the fixed list of fields above, never from the caller.
    const assigned = Object.keys(changes);
    db.prepare(`UPDATE company_projects SET ${assigned.map(name => `${name} = ?`).join(', ')}, updated_by = ?, updated_at = ?
      WHERE project = ?`).run(...assigned.map(name => changes[name]), who, now(), project);
    return {status: 'updated', project: view(getRow(db, project))};
  });
}
