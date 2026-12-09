import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import activate from '../plugin/worker.mjs';

const handlers=configPath=>{const h={};activate({panels:{handle:(n,f)=>{h[n]=f;}},settings:{get:async()=>configPath}});return h;};
const status=async configPath=>handlers(configPath)['brain.status']();

test('panel status on first run: missing or broken configuration explains setup instead of throwing',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'brain-first-run-'));
  const missing=await status(join(dir,'none.json'));
  assert.equal(missing.configured,false);
  assert.match(missing.message,/Not set up yet/);
  const bad=join(dir,'bad.json');writeFileSync(bad,'{nope');
  const broken=await status(bad);
  assert.equal(broken.configured,false);
  assert.match(broken.message,/Cannot read/);
  assert.equal((await status('relative.json')).configured,false);
});

test('HQ on first run: missing configuration is a readable error, not a crash',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hq-first-run-'));
  const r=await handlers(join(dir,'none.json'))['hq.company']({});
  assert.equal(r.ok,false);
  assert.match(r.error,/Not set up yet/);
  assert.equal((await handlers('relative.json')['hq.message']({to:'CEO',text:'hi'})).ok,false);
});
