// Decisions waiting on the owner: one list in company.db that bots write questions to and the owner answers (from HQ or here).
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {botName, callingBot, defaultDataDir, readStore, refuseSecrets, requireHomeChat, writeStore} from './shared.mjs';

const usage = 'Usage: decide ask <question> [--option <text>]... | decide answer <id> <answer> | decide list [--open]';
const schema = `
  CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    asked_by TEXT NOT NULL,
    asked_at TEXT NOT NULL,
    answer TEXT,
    answered_by TEXT,
    answered_at TEXT
  ) STRICT
`;
const storePath = dataDir => join(dataDir, 'company.db');
const view = r => ({id: r.id, question: r.question, options: JSON.parse(r.options), askedBy: r.asked_by, askedAt: r.asked_at,
  answer: r.answer, answeredBy: r.answered_by, answeredAt: r.answered_at});

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /\0/.test(value)) throw Error(`${label} must be 1 to ${max} characters`);
  return value.trim();
}

export async function listDecisions({dataDir = defaultDataDir(), open = false} = {}) {
  return readStore(storePath(dataDir), 'decisions', db =>
    db.prepare(`SELECT * FROM decisions ${open ? 'WHERE answer IS NULL' : ''} ORDER BY id DESC LIMIT 200`).all().map(view));
}

export async function askDecision({dataDir = defaultDataDir(), question, options = [], by, now = new Date()}) {
  question = text(question, 'The question', 1000);
  options = options.map(o => text(o, 'An option', 200));
  if (options.length > 6) throw Error('At most 6 options');
  refuseSecrets(question, ...options);
  return writeStore(storePath(dataDir), schema, db => {
    const r = db.prepare('INSERT INTO decisions (question, options, asked_by, asked_at) VALUES (?, ?, ?, ?) RETURNING *')
      .get(question, JSON.stringify(options), text(by, 'Asker', 100), now.toISOString());
    return view(r);
  });
}

// Only the owner answers: HQ, or this command from a terminal (not from a bot's chat).
export async function answerDecision({dataDir = defaultDataDir(), id, answer, now = new Date()}) {
  if (!Number.isSafeInteger(id) || id < 1) throw Error('Decision id must be a positive whole number');
  answer = text(answer, 'The answer', 2000);
  refuseSecrets(answer);
  return writeStore(storePath(dataDir), schema, db => {
    const row = db.prepare('SELECT * FROM decisions WHERE id = ?').get(id);
    if (!row) throw Error(`No decision ${id}`);
    if (row.answer !== null) throw Error(`Decision ${id} was already answered: ${row.answer}`);
    return view(db.prepare('UPDATE decisions SET answer = ?, answered_by = ?, answered_at = ? WHERE id = ? RETURNING *')
      .get(answer, 'owner', now.toISOString(), id));
  });
}

export async function decideCommand(args, {dataDir = defaultDataDir(), runner} = {}) {
  const [command, ...rest] = args;
  if (!['ask', 'answer', 'list'].includes(command)) return {usage};
  const {values, positionals} = parseArgs({args: rest, allowPositionals: true,
    options: {option: {type: 'string', multiple: true}, open: {type: 'boolean'}}});
  if (command === 'list') {
    if (positionals.length) throw Error(usage);
    return {decisions: await listDecisions({dataDir, open: values.open === true})};
  }
  if (command === 'ask') {
    if (positionals.length !== 1) throw Error(usage);
    const bot = requireHomeChat(await callingBot(runner));
    return {status: 'asked', decision: await askDecision({dataDir, question: positionals[0], options: values.option ?? [], by: botName(bot)})};
  }
  if (positionals.length !== 2) throw Error(usage);
  // A bot answering its own question would bypass the owner.
  let bot; try { bot = await callingBot(runner); } catch { bot = undefined; }
  if (bot) throw Error('Only the owner answers decisions: use HQ or a terminal, not a bot chat');
  return {status: 'answered', decision: await answerDecision({dataDir, id: Number(positionals[0]), answer: positionals[1]})};
}
