import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
test('fresh extension reconciles exact node receipts and missing summaries without stale generation adoption',t=>{
 const home=mkdtempSync('/tmp/wrec-');t.after(()=>rmSync(home,{recursive:true,force:true}));
 const result=spawnSync(process.execPath,['--experimental-strip-types',new URL('./fixtures/workflow-reconcile.mjs',import.meta.url).pathname],{env:{...process.env,HOME:home},encoding:'utf8',timeout:20000});
 assert.equal(result.status,0,result.stderr+result.stdout);assert.match(result.stdout,/WORKFLOW_RECONCILE_OK/);
});
