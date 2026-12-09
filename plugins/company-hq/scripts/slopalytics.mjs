#!/usr/bin/env node
// Refresh benchmark data from slopalytics.com (Artificial Analysis data): coding score and
// cost per task for every model and effort level. Writes data/slopalytics-coding.json.
// Usage: node scripts/slopalytics.mjs
import { writeFileSync } from 'node:fs';
const home = await (await fetch('https://slopalytics.com/')).text();
const src = home.match(/assets\/index-[\w-]+\.js/)?.[0];
if (!src) throw Error('Could not find the Slopalytics data bundle');
const js = await (await fetch('https://slopalytics.com/' + src)).text();
const rows = [];
for (const chunk of js.split('family:`').slice(1)) {
  const family = chunk.slice(0, chunk.indexOf('`'));
  const effort = chunk.match(/effort:`([^`]*)`/)?.[1];
  const order = Number(chunk.match(/effortOrder:(\d+)/)?.[1]);
  const code = chunk.match(/code:\{intelligence:([\d.]+),cost:([\d.e-]+)/);
  const intel = chunk.match(/intelligence:([\d.]+),cost:([\d.e-]+)/);
  if (!effort || effort === 'none' || !code) continue;
  rows.push({ family, effort, effortOrder: order, coding: +(+code[1]).toFixed(1), codingCostPerTask: +(+code[2]).toFixed(3),
    intelligence: intel ? +(+intel[1]).toFixed(1) : null, costPerTask: intel ? +(+intel[2]).toFixed(3) : null });
}
const seen = new Set(), unique = rows.filter((r) => !seen.has(r.family + r.effort) && seen.add(r.family + r.effort));
unique.sort((a, b) => a.family.localeCompare(b.family) || a.effortOrder - b.effortOrder);
writeFileSync(new URL('../data/slopalytics-coding.json', import.meta.url), JSON.stringify({ source: 'https://slopalytics.com/ (Artificial Analysis data)', fetchedAt: new Date().toISOString(), rows: unique }, null, 2) + '\n');
console.log(`Saved ${unique.length} model/effort rows to data/slopalytics-coding.json`);
