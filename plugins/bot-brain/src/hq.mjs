// Company HQ actions for the Orca panel and editor: read the company, message an executive, assign work to the CEO,
// answer a decision. Signing never happens here. Runs inside the plugin worker; there is no server.
import {readFileSync} from 'node:fs';
import {readCompany, readBots, companyPaths, norm} from './company.mjs';
import {answerDecision, listDecisions} from './decisions.mjs';
import {orca} from './runtime.mjs';

const CACHE_MS = 15000;

// Actions shared by the browser server and the Orca panel.
export function hqActions({configPath, run = orca, home}) {
  const config = () => JSON.parse(readFileSync(configPath, 'utf8'));
  const bots = () => readBots(companyPaths(config(), home).botsDir);
  const send = async (bot, subject, body, type) => {
    const r = await run(['orchestration', 'send', '--environment', 'local', '--to', 'bot:' + bot.name, '--type', type,
      '--subject', subject, '--body', body, '--json']);
    if (r?.ok === false) throw Error(r.error?.message ?? 'Orca refused the message');
    return {status: 'sent', to: bot.name};
  };
  const findBot = name => {
    const bot = bots().find(b => norm(b.name) === norm(name));
    if (!bot) throw Error(`No bot named ${name}. Create it in Orca first.`);
    return bot;
  };
  const body = (value, max = 8000) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(`Write 1 to ${max} characters`);
    return value.trim();
  };
  let cache = null;
  return {
    async company({fresh = false} = {}) {
      if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
      const value = await readCompany({configPath, run, home});
      cache = {at: Date.now(), value};
      return value;
    },
    async message({to, text}) {
      cache = null;
      return send(findBot(to), 'From the owner (HQ)', body(text), 'handoff');
    },
    async assign({text}) {
      const seat = config().company?.seats?.ceo?.bot ?? 'CEO';
      cache = null;
      return send(findBot(seat), 'New work from the owner', body(text) + '\n\nRecord it in the work tracker, then run it through the company.', 'handoff');
    },
    async answer({id, answer}) {
      const paths = companyPaths(config(), home);
      const decision = await answerDecision({dataDir: paths.dataDir, id: Number(id), answer: body(answer, 2000)});
      cache = null;
      // Tell the asker; the answer is recorded either way.
      let notified = false;
      try { await send(findBot(decision.askedBy), `Decision ${decision.id} answered`, `You asked: ${decision.question}\nThe owner decided: ${decision.answer}`, 'status'); notified = true; } catch {}
      return {status: 'answered', decision, notified};
    },
    decisions: () => listDecisions({dataDir: companyPaths(config(), home).dataDir}),
  };
}

