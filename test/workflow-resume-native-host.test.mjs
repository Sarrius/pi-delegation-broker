import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,dirname,delimiter} from 'node:path';
for(const restart of [false,true])test(`fresh Pi resumes blocked joined workflow${restart?' across a real process restart':''}`,{timeout:60000},async t=>{
 const home=mkdtempSync('/tmp/wrhost-');t.after(()=>rmSync(home,{recursive:true,force:true}));
 const agent=join(home,'.pi/agent'),result=join(home,'result.json');mkdirSync(agent,{recursive:true,mode:0o700});
 writeFileSync(join(agent,'auth.json'),JSON.stringify({anthropic:{type:'api_key',key:'fixture-native'}}));
 writeFileSync(join(agent,'settings.json'),JSON.stringify({packages:[],quietStartup:true,defaultProjectTrust:'always',defaultProvider:'workflow-resume-parent',defaultModel:'parent',retry:{enabled:false}}));
 const pi=process.env.PI_BIN??new URL('../node_modules/.bin/pi',import.meta.url).pathname;
 for(const phase of restart?['first','second']:['single']){
 const child=spawn(pi,['--offline','--no-extensions','--no-context-files','--no-skills',...(restart?['--session',join(home,'parent.jsonl')]:['--no-session']),
 '-e',new URL('./fixtures/workflow-resume-native-host.ts',import.meta.url).pathname,'-e',new URL('../extensions/pi-delegation-broker.ts',import.meta.url).pathname,'-p','--mode','json','Run workflow resume'],{
 cwd:home,detached:true,stdio:['ignore','pipe','pipe'],env:{PATH:dirname(pi)+delimiter+process.env.PATH,HOME:home,TMPDIR:home,PI_OFFLINE:'1',PI_NO_LOCAL_LLM:'1',PI_CODING_AGENT_DIR:agent,PI_DELEGATION_BROKER_STATE_DIR:join(home,'state'),WORKFLOW_RESUME_RESULT:result,WORKFLOW_RESTART_PHASE:phase,WORKFLOW_RESTART_META:join(home,'restart.json')}});
 t.after(()=>{if(child.exitCode===null)try{process.kill(-child.pid,'SIGTERM')}catch{}});
 let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)});
 const final=output.split('\n').flatMap(line=>{try{const e=JSON.parse(line);return e.type==='message_end'&&e.message?.role==='assistant'?[e.message]:[]}catch{return[]}});
 assert.equal(code,0);const expected=phase==='first'?'WORKFLOW_RESTART_FIRST_OK':'WORKFLOW_RESUME_OK';
 assert.ok(final.some(m=>m.content?.some(b=>b.text===expected)),JSON.stringify(final.at(-1)));
 assert.doesNotMatch(output,/"type":"extension_error"/);
 }
 const {job,retained} = JSON.parse(readFileSync(result,'utf8'));
 assert.equal(retained,true);
 const db = new DatabaseSync(join(home,'state','routing-history.sqlite'), {readOnly:true});
 try {
  const entries = kind => db.prepare('SELECT data FROM routing_history WHERE kind=? ORDER BY sequence').all(kind).map(r => JSON.parse(r.data));
  const routes = entries('route');
  const [ask, sibling, dependent] = job.nodes.map(n=>n.result.reportTaskId);
  const lookup = 'routing-v4:lookup:requested-off', review = 'routing-v4:review:requested-off';
  assert.deepEqual(entries('quality').map(r=>r.context).sort(), [lookup, lookup, review]);
  assert.deepEqual(routes.map(r=>r.taskId).sort(), [ask, ask, sibling, dependent].sort());
  assert.deepEqual(routes.filter(r=>r.taskId===ask).map(r=>r.context), [lookup, lookup]);
  assert.equal(routes.find(r=>r.taskId===sibling).context, review);
  assert.equal(routes.find(r=>r.taskId===dependent).context, lookup);
 } finally { db.close(); }
});
