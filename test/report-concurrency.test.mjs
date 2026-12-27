import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {writeReport,readReport} from '../src/report-store.mjs';
for(const mode of ['rename','wake'])test(`report rotation serializes cross-process old ${mode} after its generation check`,{timeout:15000},async t=>{
 const root=mkdtempSync('/tmp/rrace-');t.after(()=>rmSync(root,{recursive:true,force:true}));
 writeReport(root,{taskId:'ticket',task:'Old',status:'completed',startedAt:1,completedAt:2});
 const launch=role=>{const child=spawn(process.execPath,[new URL('./fixtures/report-race-worker.mjs',import.meta.url).pathname,root,role,mode]);let errors='';child.stderr.on('data',d=>errors+=d);t.after(()=>child.kill());const finished=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>code===0?resolve():reject(new Error(errors)))});return{child,finished}};
 const barrier=async name=>{for(let i=0;i<300;i++){if(existsSync(join(root,name)))return;await sleep(10)}assert.fail(`missing ${name}`)};
 const old=launch('old');await barrier('held');const next=launch('rotate');await barrier('rotating');
 await sleep(100);assert.equal(existsSync(join(root,'rotated')),false,'rotation must wait for the old mutation lock');
 writeFileSync(join(root,'go'),'1');await Promise.all([old.finished,next.finished]);
 const report=readReport(root,'ticket');assert.equal(report.resumeCount,1);assert.equal(report.text,'new');assert.equal(report.wakeAt,null);assert.equal(report.readAt,null);
});
