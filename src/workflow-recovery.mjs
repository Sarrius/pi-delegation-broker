import { updateJob, listJobs } from './delegation-job-store.mjs';
import { readReport, resetReportForResume } from './report-store.mjs';
import { storedInputCap, storedOutputCap, activeAssignments, overlappingAssignment } from './delegation-policy.mjs';
import { workflowNodeReportId } from './workflow-identity.mjs';

function fail(reason) { throw new Error(`workflow resume: ${reason}`); }
export function resumeWorkflowNode(root, workflowId, nodeId, { ownerSessionId, message, expectedGeneration, reportsRoot, now = Date.now() } = {}) {
 if (typeof message !== 'string' || !message.trim() || message.length > 262144 || /\0/.test(message)) fail('message must be bounded non-empty text');
 const next = updateJob(root,workflowId,job=>{
  if (!job.ownerSessionId || ownerSessionId !== job.ownerSessionId) fail('owner session does not match');
  if (job.kind !== 'workflow' || job.status !== 'failed' || job.team?.acceptingAppends || job.nodes.some(n=>n.state==='running')) fail('requires a settled failed, sealed workflow');
  const node=job.nodes.find(n=>n.id===nodeId);
  if (!node || !['blocked','handback'].includes(node.result?.status) || node.state!=='failed') fail('only a child clarification or handback can be resumed');
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== (node.resumeCount??0)) fail('node generation does not match; collect the current report');
  if (job.deadlineAt!==undefined && now>=job.deadlineAt) fail('original workflow deadline has expired');
  if (typeof node.result.sessionFile!=='string' || !node.result.sessionFile || node.result.reportTaskId!==workflowNodeReportId(workflowId,nodeId)) fail('node lacks an exact persisted fork/report binding');
  if (reportsRoot) {
   const report=readReport(reportsRoot,node.result.reportTaskId);
   if (!report || report.logicalId!==`${workflowId}/${nodeId}` || (report.resumeCount??0)!==expectedGeneration
     || report.status!==node.result.status || report.sessionFile!==node.result.sessionFile) fail('current node report does not match');
  }
  const maxAttempts=Math.min(node.contract?.work?.maxAttempts??8,node.recursion?.maxAttempts??32);
  if (!Number.isSafeInteger(node.startedAttempts) || node.startedAttempts>=maxAttempts) fail('node physical-attempt budget is exhausted or unknown');
  if (!job.team || job.team.usage.startedAttempts>=job.team.budgets.maxAttempts) fail('root physical-attempt budget is exhausted or unknown');
  // First supported continuation is metered read-only work. Never reset an old hard cap.
  if (job.budgetAccountingUncertain || storedInputCap(job)!==undefined || storedOutputCap(job)!==undefined || job.team.budgets.maxOutputTokens!==undefined) fail('capped or uncertain budget cannot safely be replenished');
  const nodes=structuredClone(job.nodes),selected=nodes.find(n=>n.id===nodeId);
  Object.assign(selected,{state:'pending',forkSessionFile:node.result.sessionFile,resumePrompt:message.trim(),resumeCount:expectedGeneration+1});
  delete selected.result;delete selected.error;
  // Only never-run dependency-blocked descendants can become runnable; paid work is immutable.
  const reactivated=new Set([nodeId]);
  let changed=true;
  while(changed){changed=false;for(const n of nodes)if(n.state==='blocked' && !n.result && (n.startedAttempts??0)===0
    && n.dependsOn.some(id=>reactivated.has(id)) && n.dependsOn.every(id=>reactivated.has(id)||nodes.find(d=>d.id===id)?.state==='completed')) {
    n.state='pending';delete n.error;reactivated.add(n.id);changed=true;
  }}
  const assignments=activeAssignments(listJobs(root),ownerSessionId);
  for(const n of nodes.filter(n=>reactivated.has(n.id)))if(overlappingAssignment(n.contract?.work,assignments))fail('reactivated work is already owned');
  const resumed={...job,status:'queued',nodes,resumeCount:(job.resumeCount??0)+1,resumePending:true,
   workflowResume:{nodeId,generation:expectedGeneration+1},team:{...job.team,joinStates:[]}};
  delete resumed.completedAt;delete resumed.terminalReason;delete resumed.recoveredFromReport;delete resumed.executionClaim;
  return resumed;
 },now);
 if(!next)fail('workflow does not exist');
 return reportsRoot ? finishWorkflowResume(root,reportsRoot,workflowId,now) : next;
}
export function finishWorkflowResume(root,reportsRoot,workflowId,now=Date.now()) {
 return updateJob(root,workflowId,job=>{
  if(!job.resumePending || job.kind!=='workflow')return job;
  const intent=job.workflowResume,node=job.nodes.find(n=>n.id===intent?.nodeId);
  if(!node || intent.generation!==node.resumeCount)fail('invalid pending generation');
  resetReportForResume(reportsRoot,workflowId,{resumeCount:job.resumeCount});
  resetReportForResume(reportsRoot,workflowNodeReportId(workflowId,node.id),{resumeCount:node.resumeCount});
  return {...job,resumePending:false};
 },now);
}
