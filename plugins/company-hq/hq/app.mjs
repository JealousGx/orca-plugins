// Company HQ page. Runs as an Orca panel or editor and talks only to this plugin's worker.
const $ = id => document.getElementById(id);
const h = (tag, props, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'style') e.style.cssText = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
};
const call = async (name, input = {}) => {
  if (!window.orca?.plugin?.request) throw Error('Open HQ inside Orca: it runs as a Company HQ panel.');
  const r = await window.orca.plugin.request(name, input, {timeoutMs: 60000});
  if (!r?.ok) throw Error(r?.error ?? 'No answer from the plugin');
  return r.value;
};
const time = iso => iso ? new Date(iso).toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'}) : '';
const day = iso => iso ? new Date(iso).toLocaleDateString(undefined, {month: 'short', day: 'numeric'}) : '';
const ago = iso => { if (!iso) return 'never'; const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 90 ? 'just now' : s < 5400 ? Math.round(s / 60) + ' min ago' : s < 172800 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' days ago'; };
const initials = name => name.split(/\s+/).map(w => w[0]).join('').slice(0, 3).toUpperCase();
const panel = (title, right, ...body) => h('section', {class: 'panel'}, h('h2', {}, h('span', {}, title), right ?? null), h('div', {class: 'body'}, ...body));
const pct = (a, b) => b ? Math.min(100, Math.round(a / b * 100)) : 0;
const bar = (value, max, mark) => { const p = pct(value, max);
  return h('div', {class: 'bar'}, h('i', {class: p >= 90 ? 'bad' : p >= 75 ? 'warn' : '', style: `width:${p}%`}), mark != null ? h('u', {style: `left:${mark}%`}) : null); };
const LEVEL = {ask: ['ask', 'Decide'], warn: ['warn', 'Check'], info: ['acc', 'Note']};

let data = null, busy = false;

// One small form per action: text box, button, and a result line.
function sendForm({placeholder, label, action, input}) {
  const box = h('textarea', {placeholder, 'aria-label': placeholder});
  const note = h('div', {});
  const btn = h('button', {onclick: async () => {
    note.className = ''; note.textContent = '';
    if (!box.value.trim()) { note.className = 'err'; note.textContent = 'Write something first.'; return; }
    btn.disabled = true;
    try { const r = await call(action, {...input, text: box.value}); box.value = ''; note.className = 'okmsg'; note.textContent = `Sent to ${r.to}.`; }
    catch (e) { note.className = 'err'; note.textContent = e.message; }
    finally { btn.disabled = false; }
  }}, label);
  box.addEventListener('input', () => { note.textContent = ''; });
  return h('div', {}, box, h('div', {class: 'row', style: 'margin-top:8px'}, h('span', {class: 'dim small'}, 'Goes to their Orca chat.'), btn), note);
}

function decisionControls(need) {
  const note = h('div', {});
  const answer = async text => {
    note.className = ''; note.textContent = 'Saving…';
    try { const r = await call('hq.answer', {id: need.decisionId, answer: text}); note.className = 'okmsg';
      note.textContent = r.notified ? 'Decided. The bot has been told.' : 'Decided. The bot could not be messaged; it will see it in the list.'; setTimeout(() => load(true), 800); }
    catch (e) { note.className = 'err'; note.textContent = e.message; }
  };
  const own = h('textarea', {placeholder: 'Or write your own answer', style: 'min-height:40px;margin-top:6px'});
  return h('div', {},
    h('div', {class: 'choices'}, ...(need.options ?? []).map(o => h('button', {onclick: () => answer(o)}, o)),
      h('button', {class: 'ghost', onclick: () => own.value.trim() ? answer(own.value) : (note.className = 'err', note.textContent = 'Write an answer first.')}, 'Answer')),
    own, note);
}

const needsPanel = () => panel('Needs you', h('span', {class: 'badge ' + (data.needs.length ? 'warn' : 'ok')}, data.needs.length || 'clear'),
  data.needs.length ? data.needs.map(n => h('div', {class: 'need'},
    h('span', {class: 'badge ' + LEVEL[n.level][0]}, LEVEL[n.level][1]),
    h('div', {}, h('div', {}, n.text), n.at ? h('div', {class: 'dim small'}, ago(n.at)) : null, n.kind === 'decision' ? decisionControls(n) : null)))
  : h('p', {class: 'empty'}, 'Nothing is waiting on you.'));

const execCard = p => h('div', {class: 'exec', role: 'button', tabindex: 0, onclick: () => go('person/' + p.id), onkeydown: e => e.key === 'Enter' && go('person/' + p.id)},
  h('div', {class: 'avatar' + (p.bot ? '' : ' off')}, initials(p.name)),
  h('div', {},
    h('div', {class: 'row'}, h('b', {}, p.name), p.bot ? h('span', {class: 'live'}, 'Bot') : h('span', {class: 'badge warn'}, 'No bot')),
    h('div', {class: 'label'}, p.role),
    h('div', {class: 'dim small'}, [p.bot?.model ?? p.intended.model ?? p.bot?.agent ?? p.intended.agent, p.running ? p.running + ' running' : null].filter(Boolean).join(' · ') || 'Model not set'),
    p.calls.cap ? h('div', {class: 'small dim', style: 'margin-top:4px'}, `${p.calls.used} of ${p.calls.cap} calls`, bar(p.calls.used, p.calls.cap)) : null));

const feedPanel = (items = data.feed) => panel('Activity', h('span', {class: 'live'}, 'Live'),
  items.length ? h('div', {class: 'scroll'}, h('table', {class: 'feed'},
    h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, 'Who'), h('th', {}, 'What'), h('th', {}, ''))),
    h('tbody', {}, items.map(f => h('tr', {}, h('td', {}, day(f.at) + ' ' + time(f.at)), h('td', {}, h('span', {class: 'badge acc'}, f.who)),
      h('td', {}, f.text), h('td', {class: 'sealed'}, f.sealed ? 'Signed' : '')))))) : h('p', {class: 'empty'}, 'No activity yet. It shows here as bots and workers act.'));

function usagePanel() {
  const providers = Object.entries(data.usage?.providers ?? {});
  return panel('Plan usage', null, providers.length ? providers.map(([name, info]) => {
    const w = info.windows.weekly ?? info.windows.monthly ?? info.windows.session;
    if (!w) return h('div', {class: 'small dim'}, name + ': ' + info.source);
    const used = w.usedPercent, reserve = w.reservePercent;
    return h('div', {style: 'margin-bottom:10px'}, h('div', {class: 'row small'}, h('b', {}, name), h('span', {class: 'dim'}, `${used}% used${reserve ? ` · ${reserve}% kept` : ''}`)),
      bar(used, 100, reserve ? 100 - reserve : null), w.resets ? h('div', {class: 'dim small'}, 'Resets ' + day(w.resets) + ' ' + time(w.resets)) : null);
  }) : h('p', {class: 'empty'}, 'Plan usage could not be read from Orca.'));
}

const projectsPanel = () => panel('Projects', h('span', {class: 'dim small'}, data.projects.length), data.projects.length
  ? h('div', {class: 'list'}, data.projects.map(p => h('div', {},
    h('div', {class: 'row'}, h('b', {}, p.project), p.priority === 'top' ? h('span', {class: 'badge acc'}, 'Top') : null),
    h('div', {class: 'dim small'}, [p.manager, p.state].filter(Boolean).join(' · ') || 'No manager yet'),
    p.open.length ? h('div', {class: 'small'}, `${p.open.length} open ask${p.open.length > 1 ? 's' : ''}`) : null)))
  : h('p', {class: 'empty'}, 'No projects yet. Tell the CEO what to build or take over.'));

const mandatesPanel = () => panel('Mandates', null, data.mandates.length ? h('div', {class: 'list'}, data.mandates.map(m => h('div', {},
  h('div', {class: 'row'}, h('b', {}, m.manager.toUpperCase() + ' → ' + m.assignees.join(', ')), h('span', {class: 'badge ' + (m.status === 'active' ? 'ok' : 'bad')}, m.status)),
  h('div', {class: 'dim small'}, `${m.used} of ${m.maxSubOrders} orders · ${m.daysLeft} days left · ${m.signature}`), bar(m.used, m.maxSubOrders))))
  : h('p', {class: 'empty'}, 'No mandates found.'));

const ordersPanel = () => panel('Orders', null, data.orders.length ? h('div', {class: 'list'}, data.orders.map(o => h('div', {},
  h('div', {class: 'row'}, h('span', {}, (o.assignee ?? 'owner') + ' · ' + (o.title ?? o.id)),
    h('span', {class: 'badge ' + (o.overdue ? 'bad' : o.stage === 'reported' ? 'ok' : 'acc')}, o.overdue ? 'overdue' : o.stage)),
  h('div', {class: 'dim small'}, 'Updated ' + ago(o.updatedAt) + (o.deadline ? ' · due ' + day(o.deadline) : '')))))
  : h('p', {class: 'empty'}, 'No signed orders yet.'));

const metric = (label, value) => h('div', {class: 'metric'}, h('span', {class: 'label'}, label), h('b', {}, value));

function overview() {
  const t = data.totals, execs = data.people.filter(p => p.executive);
  return [
    h('div', {class: 'metrics'}, metric('Calls this period', `${t.calls} / ${t.callLimit ?? '—'}`), metric('Workers running', t.running),
      metric('Decisions waiting', t.pendingDecisions), metric('Open asks', t.openAsks), metric('Orders done', t.ordersDone)),
    h('div', {class: 'grid ov'},
      h('div', {class: 'stack'}, panel('Executive team', h('span', {class: 'dim small'}, `${execs.filter(p => p.bot).length}/${execs.length} bots`), execs.map(execCard))),
      h('div', {class: 'stack'}, panel('Tell the CEO', null, sendForm({placeholder: 'What should the company build, fix or look into?', label: 'Send to CEO', action: 'hq.assign'})),
        needsPanel(), feedPanel()),
      h('div', {class: 'stack'}, usagePanel(), projectsPanel(), mandatesPanel())),
  ];
}

function people() {
  const byDept = data.departments.map(d => panel(d.name, h('span', {class: 'dim small'}, d.members.length),
    d.members.map(id => data.people.find(p => p.id === id)).map(execCard)));
  return [h('div', {class: 'metrics', style: 'grid-template-columns:repeat(auto-fit,minmax(280px,1fr))'}, byDept)];
}

function person(id) {
  const p = data.people.find(x => x.id === id);
  if (!p) return [h('p', {class: 'empty'}, 'No one with that ID.')];
  const reports = data.people.filter(x => x.manager === p.id);
  const mine = data.feed.filter(f => f.who === p.name);
  const mandate = data.mandates.find(m => m.manager === p.id);
  return [h('div', {class: 'grid'},
    h('div', {class: 'stack'}, panel(p.name, h('span', {class: 'badge ' + (p.bot ? 'ok' : 'warn')}, p.bot ? 'Bot live' : 'No bot'),
      h('div', {class: 'label'}, p.role + ' · ' + p.department),
      p.bot?.purpose ? h('p', {}, p.bot.purpose) : null,
      h('div', {class: 'small'}, 'Reports to ', h('b', {}, p.manager === 'owner' ? 'you' : data.people.find(x => x.id === p.manager)?.name ?? p.manager)),
      h('div', {class: 'small'}, 'Runs on ', h('b', {}, p.bot?.agent ?? p.intended.agent ?? '—'), ' · model ', h('b', {}, p.bot?.model ?? (p.intended.model ? p.intended.model + ' (planned; set in the bot\'s Agent and model settings)' : 'set in Orca')),
        p.intended.model && p.modelMatches === false ? h('span', {class: 'badge warn', style: 'margin-left:6px'}, 'want ' + p.intended.model) : null),
      p.calls.cap ? h('div', {class: 'small', style: 'margin-top:8px'}, `${p.calls.used} of ${p.calls.cap} worker calls`, bar(p.calls.used, p.calls.cap)) : null,
      h('div', {class: 'dim small', style: 'margin-top:6px'}, 'Last active ' + ago(p.lastActive)),
      reports.length ? h('div', {class: 'small', style: 'margin-top:8px'}, 'Directs: ', reports.map(r => r.name).join(', ')) : null,
      mandate ? h('div', {class: 'small dim'}, `Mandate: ${mandate.used} of ${mandate.maxSubOrders} orders, ${mandate.status}`) : null),
    p.bot ? panel('Message ' + p.name, null, sendForm({placeholder: `Message ${p.name}`, label: 'Send', action: 'hq.message', input: {to: p.bot.name}})) : null),
    h('div', {class: 'stack'}, feedPanel(mine)))];
}

function departments() {
  return [h('div', {class: 'metrics', style: 'grid-template-columns:repeat(auto-fit,minmax(240px,1fr))'}, data.departments.map(d => {
    const head = data.people.find(p => p.id === d.head);
    return panel(d.name, null, h('div', {class: 'small'}, 'Head: ', h('b', {}, head?.name ?? '—')),
      h('div', {class: 'dim small'}, `${d.members.length} roles · ${d.calls} calls · ${d.running} running`),
      h('div', {class: 'small', style: 'margin-top:6px'}, d.members.map(id => data.people.find(p => p.id === id)?.name).join(', ')));
  }))];
}

function authority() {
  const node = p => h('div', {class: 'orgnode' + (p.manager === 'owner' ? ' top' : ''), role: 'button', tabindex: 0, onclick: () => go('person/' + p.id)},
    h('b', {}, p.name), h('div', {class: 'dim small'}, p.kind === 'line' ? 'can direct' : 'advises'));
  const tops = data.people.filter(p => p.manager === 'owner');
  const level2 = data.people.filter(p => tops.some(t => t.id === p.manager));
  const level3 = data.people.filter(p => level2.some(t => t.id === p.manager));
  return [panel('Chain of command', null, h('div', {class: 'orgtree'},
    h('div', {class: 'orgrow'}, h('div', {class: 'orgnode top'}, h('b', {}, 'You'), h('div', {class: 'dim small'}, 'owner, full authority'))),
    h('div', {class: 'orgrow'}, tops.map(node)), h('div', {class: 'orgrow'}, level2.map(node)), h('div', {class: 'orgrow'}, level3.map(node)))),
  h('div', {class: 'grid', style: 'grid-template-columns:repeat(auto-fit,minmax(300px,1fr))'}, mandatesPanel(), ordersPanel())];
}

const VIEWS = {overview, people, departments, projects: () => [h('div', {class: 'grid', style: 'grid-template-columns:repeat(auto-fit,minmax(300px,1fr))'}, projectsPanel(), feedPanel(data.feed.filter(f => f.kind === 'order')))], authority};
function go(route) { location.hash = route; }
function render() {
  if (!data) return;
  const [route, arg] = (location.hash.slice(1) || 'overview').split('/');
  for (const a of document.querySelectorAll('.tabs a')) a.toggleAttribute('aria-current', a.getAttribute('href') === '#' + (route === 'person' ? 'people' : route));
  const view = route === 'person' ? person(arg) : (VIEWS[route] ?? overview)();
  const warnings = data.warnings.length ? h('details', {}, h('summary', {}, `${data.warnings.length} source${data.warnings.length > 1 ? 's' : ''} could not be read`), h('ul', {class: 'small dim'}, data.warnings.map(w => h('li', {}, w)))) : null;
  $('view').replaceChildren(...view, warnings ?? '');
  $('health').textContent = data.warnings.length ? 'Some sources unreadable' : 'All sources read';
  $('health').className = 'cell ' + (data.warnings.length ? 'warn' : 'ok');
  $('asof').textContent = 'Data as of ' + time(data.generatedAt);
  $('company').textContent = data.companyName;
  document.title = data.companyName + ' HQ';
}
async function load(fresh = false) {
  if (busy) return; busy = true; $('refresh').disabled = true;
  try { data = await call('hq.company', {fresh}); render(); }
  catch (e) { $('health').textContent = 'Not connected'; $('health').className = 'cell warn'; if (!data) $('view').replaceChildren(h('p', {class: 'err'}, e.message)); }
  finally { busy = false; $('refresh').disabled = false; }
}
const tick = () => { $('clock').textContent = new Date().toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit', second: '2-digit'}); };
$('refresh').addEventListener('click', () => load(true));
addEventListener('hashchange', render);
tick(); setInterval(tick, 1000);
load(); setInterval(() => load(), 30000);
