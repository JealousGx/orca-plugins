import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import activate from '../plugin/worker.mjs';

const status=async(configPath)=>{let handler;activate({panels:{handle:(_n,f)=>{handler=f;}},settings:{get:async()=>configPath}});return handler();};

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
