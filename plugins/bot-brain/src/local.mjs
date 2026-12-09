// Read-only discovery of a local Ollama. Never starts it, pulls models or calls anything but /api/tags.
const LOOPBACK=new Set(['127.0.0.1','localhost','[::1]']);

export async function localModelStatus({endpoint='http://127.0.0.1:11434',fetcher=fetch,timeoutMs=2000}={}) {
  const url=URL.canParse(endpoint)?new URL(endpoint):null;
  if(!url||!['http:','https:'].includes(url.protocol)||!LOOPBACK.has(url.hostname))throw Error('Local model endpoint must be a loopback HTTP URL');
  try {
    // A redirect could leave loopback, so treat it as a failure.
    const response=await fetcher(`${url.origin}/api/tags`,{method:'GET',redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
    if(!response.ok)return {running:false,error:'HTTP '+response.status};
    const body=await response.json();
    if(!Array.isArray(body?.models))return {running:false,error:'Unexpected response'};
    return {running:true,models:body.models.map(m=>m?.name).filter(name=>typeof name==='string')};
  } catch(e) {
    return {running:false,error:e?.name==='TimeoutError'?'Timed out':String(e?.message??e).slice(0,200)};
  }
}

export function applyLocalAvailability(registry,status) {
  return registry.map(m=>m.local===true?{...m,available:status?.running===true&&status.models.includes(m.modelId)}:m);
}
