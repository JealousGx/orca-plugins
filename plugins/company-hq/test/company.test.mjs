import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {companyView, readBots} from '../src/company.mjs';
import {askDecision, answerDecision, listDecisions} from '../src/decisions.mjs';
import {hqActions} from '../src/hq.mjs';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const register = {employees: {
  ceo: {id: 'ceo', name: 'CEO', manager: 'owner', kind: 'line', role: 'Chief Executive Officer', department: 'Executive Office'},
  auditor: {id: 'auditor', name: 'Auditor', manager: 'owner', kind: 'staff', role: 'Auditor', department: 'Audit'},
  cto: {id: 'cto', name: 'CTO', manager: 'ceo', kind: 'line', role: 'CTO', department: 'Technology'},
  developer: {id: 'developer', name: 'Developer', manager: 'cto', kind: 'line', role: 'Developer', department: 'Technology'},
}, audit: [{at: '2026-12-09T10:00:00Z', actor: 'owner', type: 'personnel.changed', data: {id: 'cto', name: 'CTO', role: 'CTO'}}]};
const config = {limits: {calls: 100, employeeCallsById: {cto: 10, developer: 50}}, company: {seats: {ceo: {bot: 'CEO', model: 'claude-opus-5-5'}}}};

test('companyView marks executives, bots and model mismatches', () => {
  const v = companyView({config, register, ledger: {records: []}, now: NOW,
    bots: [{name: 'CEO', agent: 'claude', model: 'claude-haiku-5-5'}, {name: 'CTO', agent: 'codex', model: null}]});
  const by = Object.fromEntries(v.people.map(p => [p.id, p]));
  assert.deepEqual(v.people.filter(p => p.executive).map(p => p.id), ['ceo', 'auditor', 'cto']);
  assert.equal(by.developer.executive, false);
  assert.equal(by.ceo.modelMatches, false);
  assert.match(v.needs.find(n => n.kind === 'bots').text, /1 executive has no bot yet: Auditor/);
  assert.match(v.needs.find(n => n.kind === 'models').text, /CEO \(want claude-opus-5-5\)/);
  assert.equal(v.companyName, 'Company', 'neutral name unless configured');
  assert.equal(companyView({config: {...config, company: {...config.company, name: ' Acme '}}, register, ledger: {records: []}}).companyName, 'Acme');
});

test('companyView raises caps, reserves, mandates, overdue orders and decisions', () => {
  const records = Array.from({length: 9}, (_, i) => ({employeeId: 'cto', status: 'settled', at: '2026-12-09T09:0' + i + ':00Z', modelId: 'luna'}));
  const v = companyView({config, register, now: NOW, ledger: {calls: 9, records},
    bots: [{name: 'CEO'}, {name: 'Auditor'}, {name: 'CTO'}],
    usage: {providers: {claude: {windows: {weekly: {usedPercent: 74, left: '26%', reserve: '30%', resets: '2026-12-13T06:00:00Z'}}}}},
    mandates: [{id: 'm-cto', manager: 'cto', assignees: ['developer'], maxSubOrders: 5, expiresAt: '2026-12-10T12:00:00Z', signature: 'signed'},
      {id: 'm-bad', manager: 'ceo', assignees: ['cto'], maxSubOrders: 5, expiresAt: '2026-12-20T00:00:00Z', signature: 'invalid signature'}],
    orders: [{id: 'o1', stage: 'dispatched', assignee: 'developer', mandateId: 'm-cto', deadline: '2026-12-09T11:00:00Z', updatedAt: '2026-12-09T08:00:00Z'}],
    decisions: [{id: 3, question: 'Pick a price', options: ['$9', '$19'], askedBy: 'CEO', askedAt: '2026-12-09T11:30:00Z', answer: null}]});
  const kinds = v.needs.map(n => n.kind);
  assert.equal(kinds[0], 'decision', 'decisions come first');
  for (const k of ['usage', 'cap', 'mandate', 'order']) assert.ok(kinds.includes(k), k);
  assert.equal(v.mandates.find(m => m.id === 'm-cto').used, 1);
  assert.equal(v.mandates.find(m => m.id === 'm-bad').status, 'invalid signature');
  assert.equal(v.orders[0].overdue, true);
  assert.ok(v.feed.some(f => f.kind === 'corp' && f.sealed));
  assert.equal(v.totals.pendingDecisions, 1);
  assert.match(v.needs.find(n => n.kind === 'usage').text, /claude is at its weekly reserve \(26% left, 30% kept/);
  assert.deepEqual(v.usage.providers.claude.windows.weekly, {usedPercent: 74, leftPercent: 26, reservePercent: 30, resets: '2026-12-13T06:00:00Z'});
});

test('decisions: ask, answer once, refuse a second answer and secrets', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hq-'));
  const d = await askDecision({dataDir, question: 'Which stack?', options: ['Next.js', 'SvelteKit'], by: 'CTO'});
  assert.equal((await listDecisions({dataDir, open: true})).length, 1);
  const a = await answerDecision({dataDir, id: d.id, answer: 'SvelteKit'});
  assert.equal(a.answeredBy, 'owner');
  assert.equal((await listDecisions({dataDir, open: true})).length, 0);
  await assert.rejects(answerDecision({dataDir, id: d.id, answer: 'Next.js'}), /already answered/);
  await assert.rejects(askDecision({dataDir, question: 'api_key=abcdef123456', by: 'CTO'}), /secret/);
});

test('readBots reads Orca bot folders and SOUL purpose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-'));
  mkdirSync(join(dir, 'ceo'));
  writeFileSync(join(dir, 'ceo', 'bot.json'), JSON.stringify({id: 'b1', name: 'CEO', agent: 'claude', launch: {model: 'claude-opus-5-5'}}));
  writeFileSync(join(dir, 'ceo', 'SOUL.md'), '# CEO\n\nRuns the company.\n\n## More');
  assert.deepEqual(readBots(dir), [{id: 'b1', name: 'CEO', folder: 'ceo', agent: 'claude', model: 'claude-opus-5-5', purpose: 'Runs the company.'}]);
  assert.deepEqual(readBots(join(dir, 'missing')), []);
});

test('hq actions message only known bots and answer decisions with a notice', async () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  const botsDir = join(home, '.orca', 'bots'), dataDir = join(home, '.orca', 'bot-brain');
  mkdirSync(join(botsDir, 'ceo'), {recursive: true}); mkdirSync(dataDir, {recursive: true});
  writeFileSync(join(botsDir, 'ceo', 'bot.json'), JSON.stringify({id: 'b1', name: 'CEO', agent: 'claude'}));
  const configPath = join(home, 'config.json');
  writeFileSync(configPath, JSON.stringify({company: {botsDir, dataDir}}));
  const sent = [];
  const run = async args => { sent.push(args); return {ok: true}; };
  const a = hqActions({configPath, run, home});
  assert.deepEqual(await a.assign({text: 'Build an invoicing app'}), {status: 'sent', to: 'CEO'});
  assert.ok(sent[0].includes('bot:CEO') && sent[0].includes('handoff'));
  await assert.rejects(a.message({to: 'CFO', text: 'hi'}), /No bot named CFO/);
  await assert.rejects(a.message({to: 'CEO', text: '  '}), /Write 1 to/);
  const d = await askDecision({dataDir, question: 'Ship Friday?', options: ['Yes', 'No'], by: 'CEO'});
  const r = await a.answer({id: d.id, answer: 'Yes'});
  assert.equal(r.notified, true);
  assert.ok(sent.at(-1).includes('status') && sent.at(-1).join(' ').includes('The owner decided: Yes'));
});
