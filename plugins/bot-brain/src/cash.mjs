// Prepaid API credit for a provider (for example Claude credits spent through OpenCode). Brain cannot read the
// provider's balance, so the owner sets what is left and Brain subtracts what it has launched since.
const num = (n) => Number.isSafeInteger(n) && n >= 0;

export function cashPool(limits, provider) {
  const p = limits?.cash?.[provider];
  return p && num(p.balanceMicros) && Number.isFinite(Date.parse(p.asOf)) ? { balanceMicros: p.balanceMicros, asOf: Date.parse(p.asOf), reserveMicros: num(p.reserveMicros) ? p.reserveMicros : 0 } : null;
}

export function cashLeft(state, limits, provider) {
  const pool = cashPool(limits, provider);
  if (!pool) return null;
  const spent = (state.records || [])
    .filter((r) => r.kind === 'worker' && r.provider === provider && Date.parse(r.at) >= pool.asOf)
    .reduce((sum, r) => sum + (num(r.actualMicros) ? r.actualMicros : num(r.micros) ? r.micros : 0), 0)
  return { balanceMicros: pool.balanceMicros, reserveMicros: pool.reserveMicros, asOf: pool.asOf, spentMicros: spent, leftMicros: Math.max(0, pool.balanceMicros - spent - pool.reserveMicros) };
}
