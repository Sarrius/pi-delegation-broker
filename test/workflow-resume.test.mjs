import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { TaskOrchestrator } from '../src/workflow-scheduler.mjs';
import { readJob, updateJob } from '../src/delegation-job-store.mjs';
import { readReport, writeReport, reportOwnerJob } from '../src/report-store.mjs';
import { workflowNodeReportId } from '../src/workflow-identity.mjs';
import { resumeWorkflowNode, finishWorkflowResume } from '../src/workflow-recovery.mjs';

async function fixture(t) {
 const root=mkdtempSync('/tmp/wresume-');t.after(()=>rmSync(root,{recursive:true,force:true}));
 const jobs=join(root,'jobs'),reports=join(root,'reports');
 const orchestrator=new TaskOrchestrator({root:jobs,jobId:'wf',concurrency:1,run:async node=>{
  assert.equal(node.attemptBudget.acquire().granted,true);
  const blocked=node.id==='ask';const reportTaskId=workflowNodeReportId('wf',node.id);
  const result={status:blocked?'blocked':'completed',question:blocked?'Which source?':undefined,sessionFile:'/tmp/child.jsonl',reportTaskId,usage:{output:4}};
  writeReport(reports,{...result,taskId:reportTaskId,logicalId:`wf/${node.id}`,task:node.task,startedAt:Date.now(),completedAt:Date.now()});
  return result;
 }});
 orchestrator.initialize([{id:'ask',task:'Ask',work:{taskClass:'lookup',deliverable:'Marker',maxAttempts:3}},
 {id:'sibling',task:'Independent'}, {id:'dependent',task:'Dependent',dependsOn:['ask'],inputs:['ask']}],{ownerSessionId:'owner',cwd:root});
 await orchestrator.execute();
 const now=Date.now()+1;
 writeReport(reports,{taskId:'wf',status:'failed',task:'Workflow',error:'blocked',startedAt:now,completedAt:now});
 return {jobs,reports,now};
}
test('workflow resume preserves paid siblings, root budgets, attempts and exact report generations',async t=>{
 const {jobs,reports,now}=await fixture(t);const before=readJob(jobs,'wf');
 const next=resumeWorkflowNode(jobs,'wf','ask',{ownerSessionId:'owner',message:'Use marker',expectedGeneration:0,reportsRoot:reports,now:now+1});
 assert.equal(next.status,'queued');assert.equal(next.resumeCount,1);assert.equal(next.resumePending,false);
 assert.deepEqual(next.team.usage,before.team.usage);assert.deepEqual(next.nodes[1],before.nodes[1]);
 assert.equal(next.nodes[0].startedAttempts,1);assert.equal(next.nodes[0].resumeCount,1);
 assert.equal(next.nodes[0].forkSessionFile,'/tmp/child.jsonl');assert.equal(next.nodes[2].state,'pending');
 assert.equal(readReport(reports,'wf'),undefined);assert.equal(readReport(reports,'wf-ask'),undefined);
 assert.equal(reportOwnerJob(readReport(reports,'wf-sibling'),id=>readJob(jobs,id)).jobId,'wf');
 assert.throws(()=>writeReport(reports,{taskId:'wf-ask',logicalId:'wf/ask',status:'completed',task:'old',startedAt:now,completedAt:now+2}),/generation/);
 assert.throws(()=>resumeWorkflowNode(jobs,'wf','ask',{ownerSessionId:'owner',message:'duplicate',expectedGeneration:0,reportsRoot:reports,now:now+2}),/settled|generation/);
});
test('workflow resume refuses foreign owners, stale answers, unknown attempts and caps before mutation',async t=>{
 for(const change of ['owner','generation','attempts','cap']) {
  const {jobs,reports,now}=await fixture(t);
  if(change==='attempts')updateJob(jobs,'wf',j=>({...j,nodes:j.nodes.map(n=>({...n,startedAttempts:undefined}))}));
  if(change==='cap')updateJob(jobs,'wf',j=>({...j,maxOutputTokens:500}));
  const before=readJob(jobs,'wf'),report=readReport(reports,'wf-ask');
  assert.throws(()=>resumeWorkflowNode(jobs,'wf','ask',{ownerSessionId:change==='owner'?'foreign':'owner',message:'answer',expectedGeneration:change==='generation'?1:0,reportsRoot:reports,now:now+1}),/owner|generation|attempt|cap/);
  assert.deepEqual(readJob(jobs,'wf'),before);assert.deepEqual(readReport(reports,'wf-ask'),report);
 }
});
test('resume intent can finish report rotation after restart without changing siblings',async t=>{
 const {jobs,reports,now}=await fixture(t);
 resumeWorkflowNode(jobs,'wf','ask',{ownerSessionId:'owner',message:'answer',expectedGeneration:0,now:now+1});
 assert.equal(readJob(jobs,'wf').resumePending,true);
 assert.equal(finishWorkflowResume(jobs,reports,'wf',now+2).resumePending,false);
 assert.equal(finishWorkflowResume(jobs,reports,'wf',now+3).resumePending,false);
 assert.equal(readReport(reports,'wf-sibling').status,'completed');
});
test('long and slash node names have bounded collectable report IDs',()=>{
 const root='workflow-'+'a'.repeat(100),id='review/'+ 'x'.repeat(110),taskId=workflowNodeReportId(root,id);
 assert.match(taskId,/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/);
 const job={jobId:root,kind:'workflow',nodes:[{id,result:{reportTaskId:taskId}}]};
 assert.equal(reportOwnerJob({taskId,logicalId:`${root}/${id}`},key=>key===root?job:undefined),job);
});
