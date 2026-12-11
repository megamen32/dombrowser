import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {assertLegacyModes} from './legacy-mode-policy.mjs';

test('legacy Node backend refuses unsupported policy at import instead of ignoring flags',()=>{
 assert.doesNotThrow(()=>assertLegacyModes(['scramjet','dom','pixels']));
 for(const modes of [['dom','pixels'],['dom'],['pixels'],['scramjet']])assert.throws(()=>assertLegacyModes(modes),/requires the Go backend/);
 const child=spawnSync(process.execPath,['--input-type=module','-e',`import(${JSON.stringify(new URL('./browser.mjs',import.meta.url).href)}).then(browser=>browser.shutdown())`],{
  env:{...process.env,DOMBROWSER_ENABLE_SCRAMJET:'false',DOMBROWSER_ENABLE_DOM:'true',DOMBROWSER_ENABLE_SCREEN:'true'},encoding:'utf8',timeout:5000
 });
 assert.equal(child.status,1);assert.match(child.stderr,/requires the Go backend/);
});
