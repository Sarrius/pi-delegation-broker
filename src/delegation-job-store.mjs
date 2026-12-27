import { DatabaseSync } from "node:sqlite";
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { activeAssignments, overlappingAssignment, storedInputCap, storedOutputCap } from "./delegation-policy.mjs";
import { assertStoredContract } from "./child-contract.mjs";
import { validateTeamState } from "./team.mjs";
import { resetReportForResume } from "./report-store.mjs";

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/;
const JOB_KINDS = new Set(["task", "workflow"]);
const JOB_STATUSES = new Set([
  "submitted", "queued", "running", "cancellation_requested", "completed", "failed", "cancelled", "expired", "blocked", "handback",
]);
const TERMINAL = new Set(["completed", "failed", "cancelled", "expired", "blocked", "handback"]);
const MAX_JOB_BYTES = 32 * 1024 * 1024;

function fail(message) { throw new Error(`delegation job store: ${message}`); }

function jobPath(root, jobId) {
  if (typeof jobId !== "string" || !JOB_ID.test(jobId)) fail("job id is invalid");
  const path = resolve(join(root, `${jobId}.json`));
  if (!path.startsWith(resolve(root) + sep)) fail("job path escapes the store root");
  return path;
}

function validTime(value) { return Number.isSafeInteger(value) && value >= 0; }

function validate(job) {
  if (!job || typeof job !== "object" || Array.isArray(job)) fail("job must be an object");
  if (job.schemaVersion !== 1) fail("schemaVersion must equal 1");
  if (typeof job.jobId !== "string" || !JOB_ID.test(job.jobId)) fail("job id is invalid");
  if (!JOB_KINDS.has(job.kind)) fail("kind must be task or workflow");
  if (!JOB_STATUSES.has(job.status)) fail("status is invalid");
  if (!validTime(job.submittedAt) || !validTime(job.updatedAt) || job.updatedAt < job.submittedAt) fail("timestamps are invalid");
  if (job.startedAt !== undefined && (!validTime(job.startedAt) || job.startedAt < job.submittedAt)) fail("startedAt is invalid");
  if (job.completedAt !== undefined && (!validTime(job.completedAt) || job.completedAt < job.submittedAt)) fail("completedAt is invalid");
  if (TERMINAL.has(job.status) !== (job.completedAt !== undefined)) fail("terminal jobs require completedAt and non-terminal jobs forbid it");
  if (job.deadlineAt !== undefined && (!validTime(job.deadlineAt) || job.deadlineAt <= job.submittedAt)) fail("deadlineAt is invalid");
  if (job.idempotencyKey !== undefined && (typeof job.idempotencyKey !== "string" || job.idempotencyKey.length < 1 || job.idempotencyKey.length > 200 || /[\0\r\n]/.test(job.idempotencyKey))) {
    fail("idempotencyKey is invalid");
  }
  if (typeof job.cwd !== "string" || job.cwd.length < 1 || job.cwd.length > 4096 || /\0/.test(job.cwd)) fail("cwd is invalid");
  if (job.ownerSessionId !== undefined && (typeof job.ownerSessionId !== "string" || !SESSION_ID.test(job.ownerSessionId))) fail("ownerSessionId is invalid");
  if (job.workFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(job.workFingerprint)) fail("workFingerprint is invalid");
  if (job.outputBudgetPolicy !== undefined && job.outputBudgetPolicy !== "metered_default_v2") fail("outputBudgetPolicy is invalid");
  if (job.inputBudgetPolicy !== undefined && job.inputBudgetPolicy !== "metered_default_v1") fail("inputBudgetPolicy is invalid");
  if (job.startedAttempts !== undefined && (!Number.isSafeInteger(job.startedAttempts) || job.startedAttempts < 0)) fail("startedAttempts is invalid");
  if (job.resumeCount !== undefined && (!Number.isSafeInteger(job.resumeCount) || job.resumeCount < 0)) fail("resumeCount is invalid");
  for (const [field, max] of [["sessionFile", 4096], ["forkSessionFile", 4096], ["question", 2000], ["handbackReason", 2000]]) {
    if (job[field] !== undefined && (typeof job[field] !== "string" || job[field].length < 1 || job[field].length > max || /\0/.test(job[field]))) fail(`${field} is invalid`);
  }
  if (job.resumePrompt !== undefined && (typeof job.resumePrompt !== "string" || job.resumePrompt.length < 1 || job.resumePrompt.length > 256 * 1024 || /\0/.test(job.resumePrompt))) fail("resumePrompt is invalid");
  for (const field of ["budgetAccountingUncertain", "shutdownReplaySafe", "resumePending"]) {
    if (job[field] !== undefined && typeof job[field] !== "boolean") fail(`${field} is invalid`);
  }
  for (const field of ["maxInputTokens", "maxOutputTokens"]) {
    if (job[field] !== undefined && (!Number.isSafeInteger(job[field]) || job[field] < 1)) fail(`${field} is invalid`);
  }
  if (job.kind === "task" && (typeof job.task !== "string" || job.task.length < 1 || job.task.length > 256 * 1024)) fail("task text is invalid");
  // The contract is durable intent: a malformed one must not survive a restart and silently
  // resolve into different spending than the caller asked for. Node contracts are the same
  // allowlist — without this check, a tampered workflow stage would recover and run on defaults.
  if (job.contract !== undefined) {
    try { assertStoredContract(job.contract); }
    catch (error) { fail(String(error.message).replace(/^child contract: /, "")); }
  }
  if (job.kind === "workflow") {
    if (!Array.isArray(job.nodes) || job.nodes.length < 1 || job.nodes.length > 1000) fail("workflow nodes are invalid");
    if (!Number.isSafeInteger(job.concurrency) || job.concurrency < 1 || job.concurrency > 64) fail("workflow concurrency is invalid");
    for (const node of job.nodes) {
      for (const field of ['startedAttempts', 'resumeCount']) if (node?.[field] !== undefined
        && (!Number.isSafeInteger(node[field]) || node[field] < 0)) fail(`node ${field} is invalid`);
      for (const [field, max] of [['resumePrompt', 262144], ['forkSessionFile', 4096]]) if (node?.[field] !== undefined
        && (typeof node[field] !== 'string' || !node[field] || node[field].length > max || /\0/.test(node[field]))) fail(`node ${field} is invalid`);
      if (node?.contract === undefined) continue;
      try { assertStoredContract(node.contract); }
      catch (error) {
        fail(`node ${node.id ?? "?"} ${String(error.message).replace(/^child contract: /, "")}`);
      }
    }
    if (job.team !== undefined) {
      try { validateTeamState(job.team, job.nodes); }
      catch (error) { fail(String(error.message).replace(/^team admission: /, "")); }
    }
  }
  const serialized = JSON.stringify(job);
  if (Buffer.byteLength(serialized) > MAX_JOB_BYTES) fail("job exceeds the durable size bound");
  return serialized;
}

function freezeJob(job) { return Object.freeze(structuredClone(job)); }

export function isTerminalJobStatus(status) { return TERMINAL.has(status); }
export function liveWorkflowOwner(job) {
  if (job?.kind !== 'workflow' || !Number.isSafeInteger(job.executionClaim?.pid)) return false;
  if (job.terminalReason === 'paused for controller shutdown' && job.shutdownReplaySafe === true) return false;
  try { process.kill(job.executionClaim.pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}
export function withWorkflowClaim(root, jobId, claim, action) {
  return withJobLock(root, () => {
    const job = readJob(root, jobId);
    if (!claim || job?.executionClaim?.id !== claim.id) fail('workflow execution claim was superseded');
    return action(job);
  });
}

export function writeJob(root, job) {
  const serialized = validate(job);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = jobPath(root, job.jobId);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${serialized}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return freezeJob(job);
}

export function readJob(root, jobId) {
  let path;
  try { path = jobPath(root, jobId); } catch { return undefined; }
  if (!existsSync(path)) return undefined;
  try {
    const job = JSON.parse(readFileSync(path, "utf8"));
    validate(job);
    return freezeJob(job);
  } catch { return undefined; }
}

export function listJobs(root) {
  if (!existsSync(root)) return Object.freeze([]);
  const jobs = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".json")) continue;
    const job = readJob(root, name.slice(0, -5));
    if (job) jobs.push(job);
  }
  jobs.sort((left, right) => right.updatedAt - left.updatedAt || left.jobId.localeCompare(right.jobId));
  return Object.freeze(jobs);
}

function withJobLock(root, action) {
  mkdirSync(root,{recursive:true,mode:0o700});
  const path=join(root,'submission-lock.sqlite');
  const db=new DatabaseSync(path);chmodSync(path,0o600);
  try {
    db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS gate (id INTEGER PRIMARY KEY); BEGIN IMMEDIATE');
    try {const result=action();db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  } finally {db.close();}
}
export function submitJob(root, job) {
  return withJobLock(root,()=>submitJobLocked(root,job));
}
function submitJobLocked(root, job) {
  if(job?.workFingerprint) {
    const existing=listJobs(root).find(candidate=>candidate.ownerSessionId===job.ownerSessionId && candidate.workFingerprint===job.workFingerprint && !TERMINAL.has(candidate.status));
    if(existing) return Object.freeze({created:false,job:existing});
  }
  if (job?.idempotencyKey !== undefined) {
    const existing = listJobs(root).find((candidate) => candidate.idempotencyKey === job.idempotencyKey
      && candidate.ownerSessionId === job.ownerSessionId);
    if (existing) return Object.freeze({ created: false, job: existing });
  }
  const assignments=activeAssignments(listJobs(root),job.ownerSessionId);
  for(const work of job.kind==='workflow' ? (job.nodes??[]).map(node=>node.contract?.work) : [job.contract?.work]) {
    const conflict=overlappingAssignment(work,assignments);
    if(conflict) fail(`work is already owned by ${conflict.id}`);
  }
  if (readJob(root, job?.jobId)) fail("job id already exists");
  return Object.freeze({ created: true, job: writeJob(root, job) });
}

export function updateJob(root, jobId, update, now = Date.now()) {
  return withJobLock(root,()=>updateJobLocked(root,jobId,update,now));
}
function updateJobLocked(root, jobId, update, now) {
  if (typeof update !== "function") fail("update must be a function");
  const current = readJob(root, jobId);
  if (!current) return undefined;
  const next = update(structuredClone(current));
  if (!next || next.jobId !== current.jobId || next.kind !== current.kind || next.submittedAt !== current.submittedAt) fail("update changed immutable identity");
  return writeJob(root, { ...next, updatedAt: now });
}

// An asynchronous submission reserves the assignment while the controller selects a route.
// Only a real, admitted child session transfers the assignment. Subsequent failover attempts
// retain that transfer; cancellation and terminal outcomes can never be revived by a late start.
export function markTaskAdmitted(root, jobId, now = Date.now(), { maxAttempts } = {}) {
  return updateJob(root, jobId, (job) => {
    if (job.kind !== "task") fail("only a task can be admitted as a child");
    if (maxAttempts !== undefined) {
      if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 32) fail("maxAttempts is invalid");
      if (!["submitted", "running"].includes(job.status)) fail(`task cannot be admitted from ${job.status}`);
      const used = job.startedAttempts ?? 0;
      if (used >= maxAttempts) fail("durable physical-attempt budget exceeded");
      return { ...job, status: "running", admittedAt: job.admittedAt ?? now, startedAttempts: used + 1 };
    }
    if (job.status === "running") return job;
    if (job.status !== "submitted") fail(`task cannot be admitted from ${job.status}`);
    return { ...job, status: "running", admittedAt: now };
  }, now);
}

export function resumeTaskJob(root, jobId, { message, now = Date.now(), ownerSessionId, reportsRoot } = {}) {
  if (typeof message !== "string" || !message.trim() || message.length > 256 * 1024 || /\0/.test(message)) {
    fail("resume message must be bounded non-empty text");
  }
  return withJobLock(root, () => {
    const current = readJob(root, jobId);
    if (!current) fail(`job ${jobId} does not exist`);
    if (current.kind !== "task") fail("only a task job can be resumed");
    if (typeof current.ownerSessionId !== "string" || !current.ownerSessionId || ownerSessionId !== current.ownerSessionId) fail("job owner session does not match");
    if (!["blocked", "completed", "handback"].includes(current.status)) {
      fail(`task cannot be resumed from status ${current.status}`);
    }
    if (typeof current.sessionFile !== "string" || !current.sessionFile) {
      fail("task has no persisted child sessionFile to fork from");
    }
    if (current.deadlineAt !== undefined && now >= current.deadlineAt) fail("task deadline has expired");
    const maxAttempts = Math.min(current.contract?.work?.maxAttempts ?? 3, current.recursion?.maxAttempts ?? 32);
    if (!Number.isSafeInteger(current.startedAttempts) || current.startedAttempts >= maxAttempts) fail("task physical-attempt budget is exhausted or unknown");
    // A settled run's usage does not prove every failed stream's reservation was accounted.
    // As with interrupted capped recovery, never replenish an uncertain cumulative cap.
    if (current.budgetAccountingUncertain || storedInputCap(current) !== undefined || storedOutputCap(current) !== undefined) {
      fail("capped task budget cannot safely be replenished on resume");
    }
    const assignments = activeAssignments(listJobs(root), current.ownerSessionId).filter((a) => a.id !== jobId);
    const conflict = overlappingAssignment(current.contract?.work, assignments);
    if (conflict) fail(`work is already owned by ${conflict.id}`);
    const resumed = updateJobLocked(root, jobId, (job) => {
      const next = {
        ...job,
        status: "submitted",
        forkSessionFile: job.sessionFile,
        resumePrompt: message.trim(),
        resumeCount: (job.resumeCount ?? 0) + 1,
        resumePending: true,
      };
      delete next.startedAt;
      delete next.admittedAt;
      delete next.completedAt;
      delete next.terminalReason;
      delete next.question;
      delete next.handbackReason;
      delete next.recoveredFromReport;
      return next;
    }, now);
    return reportsRoot ? finishTaskResumeLocked(root, reportsRoot, jobId, now) : resumed;
  });
}

// Durable resume intent is committed before report rotation. A crash at any point leaves
// resumePending set; recovery finishes this idempotent phase before dispatch/reconciliation.
function finishTaskResumeLocked(root, reportsRoot, jobId, now) {
  const current = readJob(root, jobId);
  if (!current?.resumePending) return current;
  resetReportForResume(reportsRoot, jobId, { resumeCount: current.resumeCount });
  return updateJobLocked(root, jobId, job => ({ ...job, resumePending: false }), now);
}

export function finishTaskResume(root, reportsRoot, jobId, now = Date.now()) {
  return withJobLock(root, () => finishTaskResumeLocked(root, reportsRoot, jobId, now));
}

export function requestJobCancellation(root, jobId, now = Date.now(), ownerSessionId) {
  return updateJob(root, jobId, (job) => {
    if (job.ownerSessionId !== undefined && ownerSessionId !== job.ownerSessionId) fail("job owner session does not match");
    if (TERMINAL.has(job.status)) return job;
    return { ...job, status: "cancellation_requested", cancelRequestedAt: now };
  }, now);
}

/**
 * Recover work after a controller process restart. A durable `running` state proves dispatch
 * started, not that the old process still owns it. Read-only work is requeued; an outstanding
 * cancellation is settled rather than relaunched.
 */
export function recoverJobs(root, now = Date.now(), { ownerSessionId, excludeJobIds = [] } = {}) {
  if (ownerSessionId !== undefined && (typeof ownerSessionId !== "string" || !SESSION_ID.test(ownerSessionId))) fail("ownerSessionId is invalid");
  const recovered = [];
  for (const current of listJobs(root)) {
    if (ownerSessionId !== undefined && current.ownerSessionId !== ownerSessionId) continue;
    if (excludeJobIds.includes(current.jobId)) continue;
    if (TERMINAL.has(current.status) || liveWorkflowOwner(current)) continue;
    const next = updateJob(root, current.jobId, (job) => {
      if (TERMINAL.has(job.status) || liveWorkflowOwner(job)) return job;
      if (job.status === "cancellation_requested") {
        return { ...job, status: "cancelled", completedAt: now, terminalReason: "cancelled during controller restart" };
      }
      const capped = storedInputCap(job) !== undefined || storedOutputCap(job) !== undefined;
      const legacyStarted = job.startedAt !== undefined && (job.inputBudgetPolicy === undefined || job.outputBudgetPolicy === undefined);
      const interruptedTask = job.kind === "task" && (job.status === "running" || job.admittedAt !== undefined || legacyStarted || job.terminalReason === "paused for controller shutdown");
      const interruptedNodes = job.kind === "workflow" && job.nodes.some((node) => node.state === "running");
      const unaccountedPause = job.kind === "workflow" && job.terminalReason === "paused for controller shutdown" && job.shutdownReplaySafe !== true;
      if (job.budgetAccountingUncertain || (interruptedTask && (capped || job.startedAttempts === undefined))
        || ((interruptedNodes || unaccountedPause) && (capped || job.team?.budgets.maxOutputTokens !== undefined))) {
        return { ...job, status: "failed", completedAt: now, terminalReason: "interrupted work has unaccounted token or attempt budget; replay denied" };
      }
      const nodes = Array.isArray(job.nodes)
        ? job.nodes.map((node) => node.state === "running" ? { ...node, state: "pending", result: undefined, error: undefined } : node)
        : undefined;
      return {
        ...job,
        status: "queued",
        ...(nodes ? { nodes } : {}),
        recoveryCount: (job.recoveryCount ?? 0) + 1,
      };
    }, now);
    if (next) recovered.push(next);
  }
  return Object.freeze(recovered);
}

export function removeJob(root, jobId) {
  try { rmSync(jobPath(root, jobId), { force: true }); return true; } catch { return false; }
}
