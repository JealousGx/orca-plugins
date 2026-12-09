// Bot pins: `profile.botPins` maps a bot's name or Orca ID to the one registry entry its picks may use.
// A name matches however it is written: "AI Research", "ai-research" and "bot:AI Research" are one bot.
const normalize=name=>String(name).trim().toLowerCase().replace(/^bot:/,'').replace(/[^a-z0-9]/g,'');

// The pin for a pick, given every name of the bot it is by or for, or undefined.
export function pinFor(botPins,names){
  if(botPins===undefined)return undefined;
  if(!botPins||typeof botPins!=='object'||Array.isArray(botPins)||Object.values(botPins).some(v=>typeof v!=='string'||!v))throw Error('Invalid botPins');
  const wanted=new Set(names.filter(n=>typeof n==='string').map(normalize).filter(Boolean));
  const found=Object.entries(botPins).find(([bot])=>wanted.has(normalize(bot)));
  return found&&{bot:found[0],model:found[1]};
}
