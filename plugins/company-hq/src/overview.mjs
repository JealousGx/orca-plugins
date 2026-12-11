import {cashLeft} from './cash.mjs'

// A plain-words picture of how Brain chose models: what is on, what it may spend, its last picks and why.

const REASONS = {
  'cold-start preference': 'No track record yet, so it took the first model on the list.',
  'starting score': 'No track record yet, so it took the model with the best starting score set for this kind of work.',
  'learned performance': 'It took the model with the best record on this kind of job.',
  'controlled exploration': 'It tried a different model on purpose, to learn.',
  benchmark: 'A test run, not real work.'
}

const parse = (text) => { try { const v = JSON.parse(text); return Array.isArray(v) ? v : null } catch { return null } }
const num = (n) => (Number.isFinite(n) ? n : null)

export function overview({ config, ledger, now = Date.now() }) {
  const registry = Array.isArray(config?.registry) ? config.registry : []
  const live = new Set(registry.filter((m) => m && m.available === true && m.hostVerified === true).map((m) => m.id))
  const records = Array.isArray(ledger?.records) ? ledger.records : []
  const real = records.filter((r) => r && r.kind === 'worker' && r.source !== 'benchmark' && r.learning?.reason !== 'benchmark')

  let usage = null
  for (let i = real.length - 1; i >= 0 && !usage; i--) {
    const u = real[i].usageAtLaunch
    if (u && (num(u.session?.usedPercent) != null || num(u.weekly?.usedPercent) != null)) {
      usage = { at: real[i].at, sessionPercent: num(u.session?.usedPercent), sessionResetsAt: num(u.session?.resetsAt), weeklyPercent: num(u.weekly?.usedPercent), weeklyResetsAt: num(u.weekly?.resetsAt) }
    }
  }

  const blocked = Object.entries(ledger?.quota || {})
    .filter(([, q]) => Number.isFinite(q?.exhaustedUntil) && q.exhaustedUntil > now)
    .map(([provider, q]) => ({ provider, until: q.exhaustedUntil }))

  const picks = real.slice(-12).reverse().map((r) => {
    const identity = parse(r.learning?.identity) || []
    const cls = parse(r.learning?.classKey) || []
    const verified = r.outcome && typeof r.outcome.success === 'boolean' ? r.outcome.success : null
    return {
      at: r.at,
      taskId: r.taskId || null,
      model: identity[0] || r.modelId,
      provider: identity[1] || r.provider || null,
      effort: identity[3] || null,
      job: [cls[0], cls[1]].filter(Boolean).join(' · ') || 'unknown job',
      why: REASONS[r.learning?.reason] || (r.learning?.reason ? String(r.learning.reason) : 'No reason was recorded.'),
      result: verified === true ? 'worked' : verified === false ? 'failed' : r.status === 'settled' ? 'not checked' : 'still running or not reported',
      costMicros: num(r.actualMicros)
    }
  })

  const shortlists = []
  for (const [fn, workloads] of Object.entries(config?.profile?.workloads || {})) {
    for (const [workload, tiers] of Object.entries(workloads || {})) {
      const steps = (Array.isArray(tiers) ? tiers : []).map((g) => (Array.isArray(g) ? g : [g]).filter((id) => live.has(id))).filter((g) => g.length)
      if (steps.length) shortlists.push({ fn, workload, steps: steps.slice(0, 4) })
    }
  }

  const checked = real.filter((r) => typeof r.outcome?.success === 'boolean')
  const worked = checked.filter((r) => r.outcome.success).length
  const rate = checked.length ? worked / checked.length : null
  const headline = checked.length < 20
    ? `Brain picks the cheapest model it thinks can finish each job. It has only ${checked.length} checked jobs so far, so it cannot yet prove it saves money.`
    : `Brain picks the cheapest model it thinks can finish each job. ${worked} of ${checked.length} checked jobs worked (${Math.round(rate * 100)}%). Whether that is cheaper than a fixed list is not tested yet.`
  const cash = Object.keys(config?.limits?.cash || {}).map((provider) => ({ provider, ...cashLeft({ records }, config.limits, provider) })).filter((c) => c.balanceMicros != null)
  return {
    cash, headline, worked, failed: checked.length - worked, successRate: rate,
    configured: Boolean(config),
    modelsOn: live.size,
    modelsKnown: registry.filter((m) => m && !String(m.modelId || '').startsWith('REPLACE')).length,
    spentMicros: num(ledger?.spent),
    calls: num(ledger?.calls),
    limits: config?.limits ? { micros: num(config.limits.micros), calls: num(config.limits.calls) } : null,
    usage, blocked, picks, shortlists,
    realJobs: real.length,
    checkedJobs: real.filter((r) => typeof r.outcome?.success === 'boolean').length
  }
}
