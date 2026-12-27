import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {TaskOrchestrator} from '../src/workflow-scheduler.mjs';
import {readJob,updateJob,recoverJobs,withWorkflowClaim} from '../src/delegation-job-store.mjs';
import {workflowNodeReportId,nodeExecutionId} from '../src/workflow-identity.mjs';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}};
function fixture(t,run){const root=mkdtempSync('/tmp/wbound-');t.after(()=>rmSync(root,{recursive:true,force:true}));const o=new TaskOrchestrator({root,jobId:'wf',run,concurrency:1});return{root,o};}
test('recovery cannot steal a workflow from a live owner',async t=>{
 const ready=deferred(),done=deferred();const {root,o}=fixture(t,async node=>{assert.equal(node.attemptBudget.acquire().granted,true);ready.resolve();await done.promise;return{status:'completed',usage:{output:7}}});
 o.initialize([{id:'one',task:'Read'}]);const running=o.execute();await ready.promise;
 assert.deepEqual(recoverJobs(root),[]);
 const contender=new TaskOrchestrator({root,jobId:'wf',run:()=>assert.fail('second dispatch')});
 await assert.rejects(()=>contender.execute(),/live execution owner/);
 assert.equal(readJob(root,'wf').team.usage.startedAttempts,1);done.resolve();assert.equal((await running).status,'completed');
});
test('superseded controller cannot charge, publish or roll back a newer claim',async t=>{
 const ready=deferred(),done=deferred();let launched;
 const {root,o}=fixture(t,async node=>{launched=node;node.attemptBudget.acquire();ready.resolve();await done.promise;return{status:'completed',usage:{output:7}}});
 o.initialize([{id:'one',task:'Read'}]);const running=o.execute();await ready.promise;
 updateJob(root,'wf',j=>({...j,executionClaim:{id:'successor',pid:process.pid}}));
 assert.equal(launched.attemptBudget.acquire().granted,false);
 const before=readJob(root,'wf');assert.throws(()=>withWorkflowClaim(root,'wf',o.executionClaim,()=>assert.fail('stale report write')),/superseded/);
 done.resolve();await assert.rejects(running,/superseded/);assert.deepEqual(readJob(root,'wf'),before);
});
test('shutdown retains joined completed work and only dispatches the never-run dependent on recovery',async t=>{
 const ready=deferred(),done=deferred(),abort=new AbortController();
 const {root,o}=fixture(t,async node=>{node.attemptBudget.acquire();ready.resolve();await done.promise;return{status:'completed',usage:{output:7}}});
 o.initialize([{id:'paid',task:'Read once'},{id:'later',task:'Read later',dependsOn:['paid']}]);
 const running=o.execute({signal:abort.signal});await ready.promise;abort.abort('shutdown');done.resolve();
 const paused=await running;assert.equal(paused.nodes[0].state,'completed');assert.equal(paused.nodes[1].startedAttempts,0);
 recoverJobs(root);let calls=0;
 const next=new TaskOrchestrator({root,jobId:'wf',run:async node=>{calls++;assert.equal(node.id,'later');assert.equal(node.attemptBudget.acquire().granted,true);return{status:'completed',usage:{output:3}}}});
 const completed=await next.execute();assert.equal(completed.status,'completed');assert.equal(calls,1);assert.equal(completed.team.usage.startedAttempts,2);assert.equal(completed.team.usage.outputTokens,10);
});
test('literal hash-fallback names cannot alias report or physical execution slots',()=>{
 const root='workflow-real',hashed=workflowNodeReportId(root,'ask/source');
 const alias=hashed.slice(root.length+1);
 assert.notEqual(workflowNodeReportId(root,alias),hashed);
 assert.notEqual(nodeExecutionId(hashed,0,0),nodeExecutionId(hashed,0,1));
 assert.notEqual(nodeExecutionId(hashed,0,1),nodeExecutionId(hashed,1,1));
 assert.match(nodeExecutionId('a'.repeat(160),50,999),/^[a-z0-9-]{1,127}$/);
});
