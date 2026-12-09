const $=id=>document.getElementById(id);
const h=(tag,props,...kids)=>{const e=document.createElement(tag);for(const [k,v] of Object.entries(props||{}))if(v!=null)e.setAttribute(k,v);for(const c of kids.flat())if(c!=null)e.append(c);return e;};
const cash$=m=>'$'+(m/1e6).toFixed(2);
const usd=m=>m==null?'unknown':m===0?'free':'$'+(m/1e6).toFixed(2);
const when=ms=>ms?new Date(ms).toLocaleString(undefined,{weekday:'short',hour:'numeric',minute:'2-digit'}):'';
const ago=iso=>{const s=(Date.now()-Date.parse(iso))/1000;return s<90?'just now':s<5400?Math.round(s/60)+' min ago':s<172800?Math.round(s/3600)+' h ago':Math.round(s/86400)+' days ago';};
const STEPS=[['A job comes in','It is sorted by kind (coding, research…) and size (tiny, routine, complex).'],['It checks the list','Each kind of job has a list of models, best first. Models that are off are skipped.'],['It checks the limits','The model needs plan room left, and total spend and calls must be under their limits.'],['It picks one','The best record so far, the first on the list if there is no record yet, or a test pick to learn.'],['The result is written down','Did the job work? Someone checks. That record is what it learns from next time.']];
const meter=(label,pct,note)=>h('div',{class:'card'},h('div',{class:'row'},h('b',{},label),h('span',{},pct==null?'—':pct+'% used')),h('div',{class:'bar'},h('i',{style:'width:'+Math.min(100,pct||0)+'%'})),note?h('div',{class:'muted small'},note):null);
function render(s){
  $('notice').textContent=s.configured?'':s.message;$('notice').hidden=s.configured;
  const view=$('view');view.hidden=!s.configured;if(!s.configured)return;
  const o=s.overview;
  const u=o.usage;
  view.replaceChildren(
    h('div',{class:'card headline'},h('b',{},'What this is for'),h('div',{},o.headline),h('div',{class:'muted small'},o.checkedJobs?o.worked+' worked · '+o.failed+' failed · '+(o.realJobs-o.checkedJobs)+' not checked':'')),
    h('h2',{},'Right now'),
    h('div',{class:'card'},h('div',{},h('b',{},o.modelsOn+' of '+o.modelsKnown),' models are on and ready.'),
      o.limits?h('div',{},h('b',{},(o.calls??0)+' of '+(o.limits.calls??'—')),' calls used. Spend so far ',h('b',{},usd(o.spentMicros)),' (an estimate; plans are paid monthly).'):null,
      ...o.blocked.map(b=>h('div',{class:'warn'},b.provider+' is blocked until '+when(b.until)+'.'))),
    ...(o.cash||[]).map(c=>h('div',{class:'card'},h('div',{class:'row'},h('b',{},'Prepaid '+c.provider+' credit'),h('span',{class:c.leftMicros<5e6?'warn':''},cash$(c.leftMicros)+' usable')),h('div',{class:'muted small'},'You said '+cash$(c.balanceMicros)+' on '+new Date(c.asOf).toLocaleDateString()+'; Brain has launched about '+cash$(c.spentMicros)+' since; '+cash$(c.reserveMicros)+' is kept back. When it hits zero Brain stops using these models. Update it: node src/cli.mjs cash <config> '+c.provider+' <USD left>'))),
    u&&u.weeklyPercent!=null?meter('Weekly plan room (when the last job started)',u.weeklyPercent,(u.weeklyResetsAt?'Resets '+when(u.weeklyResetsAt)+'. ':'')+'Seen '+ago(u.at)+'.'):null,
    u&&u.sessionPercent!=null?meter('Session plan room (when the last job started)',u.sessionPercent,u.sessionResetsAt?'Resets '+when(u.sessionResetsAt)+'.':''):null,
    h('h2',{},'Its last picks'),
    h('p',{class:'muted'},o.picks.length?o.checkedJobs+' of '+o.realJobs+' jobs have a checked result. Under about 5 per model it is mostly guessing.':'No picks yet. They show here as soon as it chooses a model for real work.'),
    ...o.picks.map(p=>h('div',{class:'card'},
      h('div',{class:'row'},h('b',{},[p.model,p.effort].filter(Boolean).join(' · ')),h('span',{class:'pill '+(p.result==='worked'?'ok':p.result==='failed'?'bad':'')},p.result)),
      h('div',{},'For '+p.job+'. '+p.why),
      h('div',{class:'muted small'},[ago(p.at),p.provider,p.costMicros!=null?usd(p.costMicros):null].filter(Boolean).join(' · ')))),
    h('h2',{},'How it works'),
    ...STEPS.map(([t,x],i)=>h('div',{class:'step'},h('span',{class:'n'},String(i+1)),h('div',{},h('b',{},t),h('div',{class:'muted'},x)))),
    h('h2',{},'Who gets which job'),
    h('p',{class:'muted'},'Only models that are on, best first. A job starts at the first group and moves on if none can take it.'),
    ...[...o.shortlists.reduce((m,x)=>m.set(x.fn,[...(m.get(x.fn)||[]),x]),new Map())].map(([fn,list])=>
      h('details',{},h('summary',{},fn),...list.map(x=>h('div',{class:'card'},h('b',{},x.workload),h('div',{class:'muted'},x.steps.map(g=>g.join(' or ')).join('  →  '))))))
  );
}
async function refresh(){$('refresh').disabled=true;try{render(await window.orca.plugin.request('brain.status',{},{timeoutMs:5000}));}catch(e){$('notice').hidden=false;$('notice').textContent='Cannot read brain status: '+e.message;$('view').hidden=true;}finally{$('refresh').disabled=false;}}
$('refresh').addEventListener('click',refresh);refresh();
