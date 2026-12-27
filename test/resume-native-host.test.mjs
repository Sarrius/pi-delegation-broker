import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {spawn} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {delimiter,dirname,join} from 'node:path';

for (const scenario of ['blocked','handback','cancel']) test(`fresh Pi ${scenario}: resume keeps history, authority and terminal ownership`,{timeout:45000},async t=>{
 const home=mkdtempSync('/tmp/pibrs-');t.after(()=>rmSync(home,{recursive:true,force:true}));
 const agent=join(home,'.pi/agent'),result=join(home,'result.json');mkdirSync(agent,{recursive:true,mode:0o700});
 writeFileSync(join(agent,'auth.json'),JSON.stringify({anthropic:{type:'api_key',key:'fixture-native'}}));
 writeFileSync(join(agent,'settings.json'),JSON.stringify({packages:[],quietStartup:true,defaultProjectTrust:'always',defaultProvider:'resume-parent',defaultModel:'parent',retry:{enabled:false}}));
 const pi=process.env.PI_BIN??new URL('../node_modules/.bin/pi',import.meta.url).pathname;
 const child=spawn(pi,['--offline','--no-context-files','--no-skills','--no-extensions','--no-session',
  '-e',new URL('./fixtures/resume-native-host.ts',import.meta.url).pathname,
  '-e',new URL('../extensions/pi-delegation-broker.ts',import.meta.url).pathname,'-p','--mode','json','Run offline resume acceptance'],{
  stdio:['ignore','pipe','pipe'],cwd:home,env:{PATH:dirname(pi)+delimiter+process.env.PATH,HOME:home,TMPDIR:home,LANG:'en_US.UTF-8',
   PI_OFFLINE:'1',PI_NO_LOCAL_LLM:'1',PI_CODING_AGENT_DIR:agent,PI_DELEGATION_BROKER_STATE_DIR:join(home,'state'),RESUME_RESULT:result,RESUME_SCENARIO:scenario},detached:true,
 });
 t.after(()=>{if(child.exitCode===null)try{process.kill(-child.pid,'SIGTERM')}catch{}});
 let output='';const capture=d=>{output+=d};child.stdout.on('data',capture);child.stderr.on('data',capture);
 const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve)});
 assert.equal(code,0,output);assert.match(output,/RESUME_PARENT_OK/,output);
 const evidence=JSON.parse(readFileSync(result,'utf8'));assert.equal(evidence.childRequests,2);assert.equal(evidence.retainedHistory,true);
 if(scenario==='cancel') {assert.equal(evidence.job.status,'cancelled');assert.equal(evidence.childAborts,1);}
 else assert.equal(evidence.report.verificationStatus,'accepted');
 assert.equal(new Set(evidence.childSessionIds).size,2);
 assert.doesNotMatch(output,/"type":"extension_error"/);
 const db = new DatabaseSync(join(home,'state','routing-history.sqlite'), {readOnly:true});
 try {
  const entries = kind => db.prepare('SELECT data FROM routing_history WHERE kind=? ORDER BY sequence').all(kind).map(r => JSON.parse(r.data));
  const routes = entries('route');
  assert.deepEqual(routes.map(r=>r.taskId), [evidence.job.jobId, evidence.job.jobId]);
  const context = 'routing-v4:lookup:requested-off';
  assert.deepEqual(entries('quality').map(r=>r.context), scenario==='cancel' ? [] : [context]);
  assert.deepEqual(routes.map(r=>r.context), [context, context]);
 } finally { db.close(); }
});
