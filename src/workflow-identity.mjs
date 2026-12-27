import { createHash } from 'node:crypto';

/** Preserve legacy simple IDs; bound compound IDs independently of display node names. */
export function workflowNodeReportId(rootId, nodeId) {
  const legacy = `${rootId}-${nodeId}`;
  return !nodeId.startsWith('node-') && /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(legacy) ? legacy
    : `${rootId.slice(0,70)}-node-${createHash('sha256').update(JSON.stringify([rootId,nodeId])).digest('hex')}`;
}
export function workflowReportNode(job, report) {
  if (job?.kind !== 'workflow' || !report) return undefined;
  return job.nodes?.find(node => report.logicalId === `${job.jobId}/${node.id}`
    && report.taskId === workflowNodeReportId(job.jobId,node.id));
}
export function nodeExecutionId(reportId, generation = 0, startedAttempts = 0) {
  return `wexec-${createHash('sha256').update(JSON.stringify([reportId,generation,startedAttempts])).digest('hex')}`;
}
