import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {TaskOrchestrator} from '../../src/workflow-scheduler.mjs';
import {readJob,updateJob} from '../../src/delegation-job-store.mjs';
import {readReport,writeReport} from '../../src/report-store.mjs';
const state=join(process.env.HOME,'.pi/agent/delegation-broker'),jobs=join(state,'jobs'),reports=join(state,'reports');
mkdirSync(state,{recursive:true});writeFileSync(join(state,'enabled.json'),'{"enabled":false}');
const owner='qa-owner',now=Date.now();
function make(id,terminal=false){
 const o=new TaskOrchestrator({root:jobs,jobId:id,run:async()=>assert.fail('must not dispatch')});
 o.initialize([{id:'child',task:'Inspect source',work:{taskClass:'review',deliverable:'Finding'}}],{ownerSessionId:owner,cwd:process.cwd(),submittedAt:now-1000});
 return updateJob(jobs,id,j=>({...j,status:terminal?'failed':'running',startedAt:now-900,...(terminal?{completedAt:now-50}:{}),
 nodes:j.nodes.map(n=>({...n,state:terminal?'failed':'running',startedAttempts:1}))}));
}
make('crash-node');make('stale-node');make('crash-summary',true);
const receipt=(root,extra={})=>({taskId:`${root}-child`,logicalId:`${root}/child`,status:'blocked',task:'Inspect source',question:'Which source?',sessionFile:'/tmp/child-fixture.jsonl',usage:{output:9},startedAt:now-800,completedAt:now-100,...extra});
writeReport(reports,receipt('crash-node'));writeReport(reports,receipt('stale-node',{resumeCount:1}));
make('broken-rotation');
updateJob(jobs,'broken-rotation',j=>({...j,status:'queued',resumePending:true,resumeCount:1,workflowResume:{nodeId:'child',generation:1},nodes:j.nodes.map(n=>({...n,state:'pending',resumeCount:1}))}));
writeReport(reports,{...receipt('broken-rotation'),taskId:'broken-rotation',logicalId:'broken-rotation',status:'failed',error:'prior generation'});
const archive=join(reports,'history','broken-rotation','0');mkdirSync(archive,{recursive:true});writeFileSync(join(archive,'broken-rotation.json'),'{}');
const hooks=new Map(),tools=new Map();const pi={events:{on(){},emit(){}},on(n,h){hooks.set(n,h)},registerTool(t){tools.set(t.name,t)},registerCommand(){}};
(await import('../../extensions/pi-delegation-broker.ts')).default(pi);
const ctx={cwd:process.cwd(),sessionManager:{getSessionId:()=>owner},modelRegistry:{getAll:()=>[]},ui:{notify(){}}};
await hooks.get('session_start')({},ctx);
const job=readJob(jobs,'crash-node');assert.equal(job.nodes[0].result.question,'Which source?');assert.equal(job.nodes[0].result.sessionFile,'/tmp/child-fixture.jsonl');
assert.equal(job.team.usage.outputTokens,9);assert.equal(job.nodes[0].startedAttempts,1);
assert.equal(readJob(jobs,'broken-rotation').resumePending,true);
assert.equal(readJob(jobs,'broken-rotation').recoveryCount,undefined,'failed rotation cannot grant replay or prevent another job reconciliation');
assert.equal(readJob(jobs,'stale-node').nodes[0].result,undefined,'future/wrong generation must not be adopted');
assert.equal(readReport(reports,'crash-summary').status,'failed','terminal job without summary is projected');
assert.notEqual((await tools.get('delegate_collect').execute('collect',{taskId:'crash-node-child'})).isError,true);
await hooks.get('session_shutdown')?.();console.log('WORKFLOW_RECONCILE_OK');
