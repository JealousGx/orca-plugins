// Company HQ data: one read-only view of the company, gathered from Corp, Bot Brain, Orca's bot folders and plan usage.
// Nothing here writes: opening or refreshing HQ never changes budgets, orders or bots.
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Store} from './store.mjs';
import {providersOf, usageProvidersOf} from './providers.mjs';
import {readCapacity} from './capacity.mjs';
import {usageView} from './routing.mjs';
import {orca} from './runtime.mjs';
import {projectsCommand} from './projects.mjs';
import {workCommand} from './work.mjs';
import {listDecisions} from './decisions.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const tryJson = path => { try { return readJson(path); } catch { return null; } };
export const norm = s => String(s ?? '').toLowerCase().replace(/^bot:/, '').replace(/[^a-z0-9]+/g, '');
const firstParagraph = soul => soul.replace(/\r\n/g, '\n').split(/\n\s*\n/).map(p => p.replace(/\s*\n\s*/g, ' ').trim())
  .find(p => p && !p.startsWith('#')) ?? null;

// Where each source lives. Brain config `company` may override any of them.
export function companyPaths(config, home = homedir()) {
  const c = config.company ?? {};
  const corpConfig = c.corpConfig ?? join(home, '.config', 'orca-corp', 'corp.json');
  return {
    corpConfig,
    corpDir: c.corpDir ?? join(ROOT, '..', 'orca-corp'),
    mandatesDir: c.mandatesDir ?? join(dirname(corpConfig), 'mandates'),
    botsDir: c.botsDir ?? join(home, '.orca', 'bots'),
    dataDir: c.dataDir ?? join(home, '.orca', 'bot-brain'),
  };
}

export function readBots(botsDir) {
  if (!existsSync(botsDir)) return [];
  return readdirSync(botsDir, {withFileTypes: true}).filter(d => d.isDirectory()).flatMap(d => {
    const bot = tryJson(join(botsDir, d.name, 'bot.json'));
    if (!bot) return [];
    let soul = null; try { soul = firstParagraph(readFileSync(join(botsDir, d.name, 'SOUL.md'), 'utf8')); } catch {}
    return [{id: bot.id, name: bot.name, folder: d.name, agent: bot.agent ?? null, model: bot.launch?.model ?? null, purpose: soul}];
  });
}

export async function readMandates({mandatesDir, corpDir, publicKey, stateDir}) {
  if (!existsSync(mandatesDir)) return [];
  let verify = null;
  try { if (publicKey) verify = (await import(pathToFileURL(join(corpDir, 'src', 'order.mjs')).href)).verifyMandate; } catch {}
  const names = readdirSync(mandatesDir);
  return names.filter(n => n.endsWith('.json') && !n.endsWith('.signed.json')).flatMap(n => {
    const draft = tryJson(join(mandatesDir, n));
    if (!draft?.id) return [];
    const signedName = n.replace(/\.json$/, '.signed.json');
    let signature = 'unsigned';
    if (names.includes(signedName)) {
      const envelope = tryJson(join(mandatesDir, signedName));
      if (!verify) signature = 'signed (not checked)';
      else { try { verify(envelope, publicKey); signature = 'signed'; } catch { signature = 'invalid signature'; } }
    }
    const revoked = stateDir ? existsSync(join(stateDir, '.mandate-revoked-' + draft.id + '.json')) : false;
    return [{id: draft.id, manager: draft.manager, assignees: draft.assignees, allowedWork: draft.allowedWork,
      maxSubOrders: draft.maxSubOrders, issuedAt: draft.issuedAt, expiresAt: draft.expiresAt, signature, revoked}];
  });
}

export function readOrders(stateDir) {
  if (!stateDir || !existsSync(stateDir)) return [];
  return readdirSync(stateDir).filter(n => /^[a-z0-9][a-z0-9-]{0,63}\.json$/.test(n)).flatMap(n => {
    const r = tryJson(join(stateDir, n));
    if (!r?.orderId) return [];
    const task = tryJson(join(stateDir, r.orderId + '.task.json'));
    return [{id: r.orderId, stage: r.stage, assignee: r.assignee ?? null, mandateId: r.mandateId ?? null,
      parentOrderId: r.parentOrderId ?? null, deadline: r.deadline ?? null, updatedAt: r.updatedAt ?? null,
      title: task?.title ?? task?.order?.title ?? null, outcome: r.outcome ?? null}];
  });
}

async function readUsage(config, run) {
  let rateLimits;
  const capacity = await readCapacity(async () => { const a = await run(['account', 'list', '--json']); rateLimits = a?.result?.rateLimits; return a; },
    config.profile, config.registry);
  return usageView(rateLimits, capacity, config.profile.capacityReserve, usageProvidersOf(config.registry, rateLimits));
}

// Everything HQ shows, read from disk and Orca. A source that cannot be read becomes a warning, not a failure.
export async function readCompany({configPath, run = orca, home = homedir(), usage = true, now = Date.now()}) {
  const config = readJson(configPath);
  const paths = companyPaths(config, home);
  const warnings = [];
  const attempt = async (what, fn, fallback) => { try { return await fn(); } catch (e) { warnings.push(`${what}: ${e.message}`); return fallback; } };
  const corp = existsSync(paths.corpConfig) ? await attempt('Corp config', () => readJson(paths.corpConfig), null) : null;
  if (!corp) warnings.push('Corp config not found at ' + paths.corpConfig);
  const registerPath = corp?.personnelPath ?? join(home, '.orca-command-center', 'state.json');
  const register = await attempt('Personnel register', () => readJson(registerPath), {employees: {}, audit: []});
  const ledger = isAbsolute(config.statePath ?? '') ? new Store(config.statePath, config.limits, {providers: providersOf(config.registry)}).snapshot()
    : (warnings.push('Bot Brain statePath must be absolute'), {spent: 0, calls: 0, records: []});
  const [mandates, projects, decisions, plan] = await Promise.all([
    attempt('Mandates', () => readMandates({mandatesDir: paths.mandatesDir, corpDir: paths.corpDir, publicKey: corp?.ownerPublicKey, stateDir: corp?.stateDir}), []),
    attempt('Projects', async () => (await projectsCommand(['list'], {dataDir: paths.dataDir})).projects, []),
    attempt('Decisions', () => listDecisions({dataDir: paths.dataDir}), []),
    usage ? attempt('Plan usage', () => readUsage(config, run), null) : null,
  ]);
  const openWork = {};
  for (const p of projects) if (p.repo && existsSync(p.repo))
    openWork[p.project] = await attempt('Open asks for ' + p.project, async () => (await workCommand(['open', '--repo', p.repo], {dataDir: paths.dataDir})).items ?? [], []);
  // Folders can outlive their bot (deleted in Orca, or left by an import): keep only bots Orca lists, when it answers.
  let bots = readBots(paths.botsDir);
  const listed = await attempt('Orca bot list', async () => { const r = await run(['bot', 'list', '--environment', 'local', '--json']); return r?.ok === true && Array.isArray(r.result?.bots) ? r.result.bots : null; }, null);
  if (listed) bots = bots.filter(b => listed.some(x => x.id === b.id || norm(x.name) === norm(b.name)));
  return companyView({config, register, ledger, bots, mandates, orders: readOrders(corp?.stateDir),
    projects, openWork, decisions, usage: plan, warnings, now});
}

const CAP_WARN = 0.8;
// Bot Brain's usage view writes shares as text ("26%"); HQ uses whole percentages.
const percent = v => typeof v === 'number' ? v : Number.parseFloat(String(v ?? '').replace('%', ''));
export function planUsage(usage) {
  const out = {};
  for (const [name, info] of Object.entries(usage?.providers ?? {})) {
    const windows = {};
    for (const [w, x] of Object.entries(info.windows ?? {})) {
      const used = percent(x.usedPercent);
      if (!Number.isFinite(used)) continue;
      const reserve = percent(x.reserve);
      windows[w] = {usedPercent: Math.round(used), leftPercent: Math.round(100 - used), reservePercent: Number.isFinite(reserve) ? Math.round(reserve) : 0, resets: x.resets ?? null};
    }
    out[name] = {source: info.source, windows};
  }
  return out;
}
// Pure: shapes the sources into what HQ draws, including the "needs you" list.
export function companyView({config, register, ledger, bots = [], mandates = [], orders = [], projects = [], openWork = {}, decisions = [],
  usage = null, warnings = [], now = Date.now()}) {
  const employees = Object.values(register.employees ?? {});
  const seats = config.company?.seats ?? {};
  const caps = config.limits?.employeeCallsById ?? {};
  const records = ledger.records ?? [];
  const botFor = e => bots.find(b => norm(b.name) === norm(seats[e.id]?.bot ?? e.name) || norm(b.name) === norm(e.id)) ?? null;
  const people = employees.map(e => {
    const mine = records.filter(r => r.employeeId === e.id);
    const bot = botFor(e), seat = seats[e.id] ?? {};
    // Executives answer to the owner or to whoever does: they get permanent bots. Everyone else is a per-job worker role.
    const chief = employees.find(x => x.id === e.manager);
    return {id: e.id, name: e.name, role: e.role, department: e.department, kind: e.kind, manager: e.manager,
      executive: Object.hasOwn(seats, e.id) || e.manager === 'owner' || chief?.manager === 'owner',
      bot: bot && {name: bot.name, folder: bot.folder, agent: bot.agent, model: bot.model, purpose: bot.purpose},
      intended: {agent: seat.agent ?? null, model: seat.model ?? null},
      // Orca keeps a bot's model in its own storage; bot.json carries it only sometimes. Unknown is not a mismatch.
      modelMatches: !seat.model || !bot?.model ? null : norm(bot.model) === norm(seat.model),
      calls: {used: mine.length, cap: Object.hasOwn(caps, e.id) ? caps[e.id] : (config.limits?.employeeCalls ?? null)},
      running: mine.filter(r => !['settled', 'released'].includes(r.status)).length,
      lastActive: mine.map(r => r.at).filter(Boolean).sort().at(-1) ?? null};
  });
  const ordersByMandate = id => orders.filter(o => o.mandateId === id).length;
  const mandateView = mandates.map(m => {
    const expires = Date.parse(m.expiresAt);
    const status = m.revoked ? 'revoked' : m.signature !== 'signed' && m.signature !== 'signed (not checked)' ? m.signature
      : expires <= now ? 'expired' : 'active';
    return {...m, used: ordersByMandate(m.id), status, daysLeft: Math.max(0, Math.round((expires - now) / 864e5))};
  });
  const orderView = orders.map(o => ({...o, overdue: o.stage !== 'reported' && o.deadline && Date.parse(o.deadline) < now}))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

  const needs = [];
  for (const d of decisions.filter(d => !d.answer)) needs.push({kind: 'decision', level: 'ask', text: `${d.askedBy} asks: ${d.question}`, at: d.askedAt, decisionId: d.id, options: d.options});
  const plan = planUsage(usage);
  for (const [p, info] of Object.entries(plan)) for (const [w, x] of Object.entries(info.windows))
    if (x.reservePercent > 0 && x.leftPercent <= x.reservePercent)
      needs.push({kind: 'usage', level: 'warn', text: `${p} is at its ${w} reserve (${x.leftPercent}% left, ${x.reservePercent}% kept for you)`, at: x.resets});
  const missing = people.filter(p => p.executive && !p.bot);
  if (missing.length) needs.push({kind: 'bots', level: 'warn', text: `${missing.length} executive${missing.length > 1 ? 's have' : ' has'} no bot yet: ${missing.map(p => p.name).join(', ')}`});
  const wrongModel = people.filter(p => p.bot && p.modelMatches === false);
  if (wrongModel.length) needs.push({kind: 'models', level: 'info', text: `Model not set as planned: ${wrongModel.map(p => `${p.name} (want ${p.intended.model})`).join(', ')}`});
  for (const p of people) if (p.calls.cap && p.calls.used / p.calls.cap >= CAP_WARN)
    needs.push({kind: 'cap', level: 'warn', text: `${p.name} has used ${p.calls.used} of ${p.calls.cap} calls`});
  for (const m of mandateView) {
    if (m.status !== 'active') needs.push({kind: 'mandate', level: 'warn', text: `Mandate ${m.id} is ${m.status}`});
    else if (m.daysLeft <= 2) needs.push({kind: 'mandate', level: 'info', text: `Mandate ${m.id} expires in ${m.daysLeft} day${m.daysLeft === 1 ? '' : 's'}`, at: m.expiresAt});
  }
  for (const o of orderView.filter(o => o.overdue)) needs.push({kind: 'order', level: 'warn', text: `Order ${o.id} for ${o.assignee ?? 'unassigned'} is overdue`, at: o.deadline});
  const stale = records.filter(r => r.status === 'reserved' && now - Date.parse(r.at) > 6 * 3600e3);
  if (stale.length) needs.push({kind: 'ledger', level: 'info', text: `${stale.length} worker pick${stale.length > 1 ? 's' : ''} reserved over 6 h with no worker attached`});

  const nameOf = id => employees.find(e => e.id === id)?.name ?? id;
  const feed = [
    ...(register.audit ?? []).map(a => ({at: a.at, who: a.actor === 'owner' ? 'Owner' : nameOf(a.actor), kind: 'corp',
      text: a.type === 'personnel.changed' ? `Enrolled ${a.data?.name ?? a.data?.id} as ${a.data?.role ?? 'employee'}` : a.type.replace(/[._]/g, ' '), sealed: true})),
    ...orders.map(o => ({at: o.updatedAt, who: nameOf(o.assignee) ?? 'Corp', kind: 'order', text: `Order ${o.title ?? o.id}: ${o.stage}`, sealed: true})),
    ...records.map(r => ({at: r.at, who: nameOf(r.pickOwner ?? r.employeeId ?? 'Bot Brain'), kind: 'worker',
      text: `${r.kind === 'worker' || r.source === 'pick' ? 'Worker' : 'Task'} on ${r.modelId}${r.pickFunction ? ' for ' + r.pickFunction : ''}: ${r.status}${r.outcome ? (r.outcome.success ? ', worked' : ', failed') : ''}`})),
    ...decisions.flatMap(d => [{at: d.askedAt, who: d.askedBy, kind: 'decision', text: `Asked: ${d.question}`},
      ...(d.answer ? [{at: d.answeredAt, who: 'Owner', kind: 'decision', text: `Decided: ${d.answer}`}] : [])]),
  ].filter(x => x.at).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 80);

  const departments = [...new Set(employees.map(e => e.department))].map(name => {
    const members = people.filter(p => p.department === name);
    return {name, head: members.find(p => p.executive)?.id ?? null, members: members.map(p => p.id),
      calls: members.reduce((s, p) => s + p.calls.used, 0), running: members.reduce((s, p) => s + p.running, 0)};
  });
  const openCount = Object.values(openWork).reduce((s, l) => s + l.length, 0);
  return {
    // `company.name` in the Brain config brands HQ ("Acme" shows "Acme HQ").
    companyName: typeof config.company?.name === 'string' && config.company.name.trim() ? config.company.name.trim().slice(0, 40) : 'Company',
    generatedAt: new Date(now).toISOString(),
    people, departments, needs, feed, decisions,
    projects: projects.map(p => ({...p, open: (openWork[p.project] ?? []).map(i => ({id: i.id, text: i.text ?? i.ask, missing: i.open}))})),
    mandates: mandateView, orders: orderView.slice(0, 40), usage: {providers: plan},
    totals: {calls: ledger.calls ?? 0, callLimit: config.limits?.calls ?? null, spentMicros: ledger.spent ?? 0, microLimit: config.limits?.micros ?? null,
      running: records.filter(r => !['settled', 'released'].includes(r.status)).length, openAsks: openCount,
      ordersDone: orders.filter(o => o.stage === 'reported').length, pendingDecisions: decisions.filter(d => !d.answer).length},
    warnings,
  };
}
