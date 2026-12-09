// Official TypeSafe API: https://docs.typesafe.ai/api/system-one
export async function decide({summary,candidates,key,model='jev-latest',fetcher=fetch}) {
  if (!key || typeof summary!=='string' || summary.length>2000 || candidates.length<2 || candidates.length>32) return null;
  const criteria=Object.fromEntries(candidates.map((c,i)=>['m'+i, c.id+'; strength '+c.strength+'; estimated microdollars '+c.costMicros]));
  criteria.abstain='No candidate can be reliably preferred';
  try {
    const response=await fetcher('https://api.typesafe.ai/v1/systemone',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},signal:AbortSignal.timeout(10000),body:JSON.stringify({model,state:summary,questions:{route:{type:'choice',instructions:'Choose an adequate candidate for the task; prefer low total completion cost and avoid unnecessary reasoning. API estimates do not measure subscription quota. Abstain if uncertain.',criteria}}})});
    if(!response.ok) return null;
    const a=(await response.json()).answers?.route;
    if(a?.type!=='choice'||!Object.hasOwn(criteria,a.choice)||a.choice==='abstain'||!Number.isFinite(a.confidence)||a.confidence<0||a.confidence>1) return null;
    return {modelId:candidates[Number(a.choice.slice(1))].id,confidence:a.confidence};
  } catch {return null;}
}
