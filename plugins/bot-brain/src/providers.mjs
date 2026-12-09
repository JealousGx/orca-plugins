// Providers are Orca agent IDs. The four below are known without a registry; any other agent a registry
// row names (for example one `discover` added) is a provider too, so a new provider needs no code change.
export const ROUTABLE_PROVIDERS=Object.freeze(['codex','claude','antigravity','opencode']);
// Providers whose plan usage Orca reports by default; others count once the registry names them and
// Orca reports usage under the same ID.
export const USAGE_PROVIDERS=Object.freeze(['claude','codex','antigravity']);

const ID=/^[a-z][a-z0-9-]{0,39}$/;
export const isProviderId=p=>typeof p==='string'&&ID.test(p);

// Every provider this configuration can name: the built-in four plus each registry row's agent.
export function providersOf(registry){
  const out=new Set(ROUTABLE_PROVIDERS);
  for(const m of Array.isArray(registry)?registry:[])if(isProviderId(m?.agent))out.add(m.agent);
  return [...out];
}

// Registry agents whose usage Orca reports, plus the default usage providers.
export function usageProvidersOf(registry,rateLimits){
  const out=new Set(USAGE_PROVIDERS);
  for(const p of providersOf(registry))if(rateLimits&&typeof rateLimits==='object'&&Object.hasOwn(rateLimits,p))out.add(p);
  return [...out];
}
