import { assertIndependentNodeScopes, storedInputCap, storedOutputCap } from "./delegation-policy.mjs";
import { basename, dirname, isAbsolute } from "node:path";
import { randomUUID } from 'node:crypto';
import { normalizeControllerAcceptanceSpecs } from "./acceptance-plan.mjs";
import { normalizeContract } from "./child-contract.mjs";
import {
  isTerminalJobStatus, readJob, submitJob, updateJob, liveWorkflowOwner,
} from "./delegation-job-store.mjs";
import { normalizeRecursivePolicy } from "./recursive-admission.mjs";
import {
  admitTeamNodes,
  evaluateTeamJoins,
  normalizeTaskAdmission,
  normalizeTeamJoin,
  normalizeTeamMetadata,
  teamProposalDigest,
  validateTeamState,
} from "./team.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const TIER = new Set(["cheap", "standard", "frontier"]);
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/;
function fail(message) { throw new Error(`task orchestrator: ${message}`); }
function ownerSession(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !SESSION_ID.test(value)) fail("ownerSessionId is invalid");
  return value;
}
function requireOwner(job, requested) {
  if (job.ownerSessionId !== undefined && requested !== job.ownerSessionId) fail("workflow owner session does not match");
}
function oneLine(value, max = 500) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Human-readable terminal summary with controller-owned reasons and artifact references. */
export function formatWorkflowSummary(workflowId, state) {
  if (typeof workflowId !== "string" || !TASK_ID.test(workflowId)) fail("workflow id is invalid");
  if (!state || !Array.isArray(state.nodes)) fail("workflow state is invalid");
  const incomplete = state.nodes.filter((node) => node.state !== "completed");
  const joins = Array.isArray(state.team?.joinStates) ? state.team.joinStates.filter((join) => join.status !== "accepted") : [];
  if (!incomplete.length && !joins.length) return `Workflow ${workflowId} completed.`;
  const lines = incomplete.map((node) => {
    const dependency = node.state === "blocked" ? `dependency failed: ${(node.dependsOn ?? []).join(", ") || "unknown"}` : undefined;
    const clarification = node.result?.status === "blocked"
      ? `child needs clarification: ${oneLine(node.result.question) ?? "see node report"}`
      : node.result?.status === "handback"
        ? `child handed back: ${oneLine(node.result.handbackReason) ?? "see node report"}` : undefined;
    const reason = oneLine(node.error) ?? clarification ?? oneLine(node.result?.error) ?? dependency ?? "no terminal reason recorded";
    const route = Array.isArray(node.result?.route) && node.result.route.length
      ? ` [route: ${node.result.route.map((attempt) => `${attempt.resourceId ?? "unassigned"}:${attempt.outcome ?? "unknown"}`).join(" → ")}]`
      : "";
    const report = typeof node.result?.reportTaskId === "string" ? ` [report: ${node.result.reportTaskId}]` : "";
    return `- ${node.id}: ${node.state} — ${reason}${route}${report}`;
  });
  if (joins.length) lines.push(...joins.map((join) => `- join:${join.id}: ${join.status} — ${join.reason ?? join.policy ?? "join not accepted"}`));
  return `Workflow ${workflowId} has ${incomplete.length} failed/blocked stages${joins.length ? ` and ${joins.length} unresolved joins` : ""}:\n${lines.join("\n")}`;
}

/** Workflow nodes are read-only by contract. */
export function workflowObserveCapabilityRequest(node, taskId, controllerBudget) {
  if (!node || typeof node !== "object" || typeof node.task !== "string" || !node.task.trim()) fail("node is invalid");
  if (typeof taskId !== "string" || !TASK_ID.test(taskId)) fail("task id is invalid");
  return Object.freeze({
    taskId,
    taskDescription: node.task,
    operationClass: "observe",
    ...(node.capabilities?.length ? { requiredCapabilities: Object.freeze([...node.capabilities]) } : {}),
    ...(node.tier ? { modelTier: node.tier } : {}),
    ...(controllerBudget && typeof controllerBudget === "object" ? { budget: Object.freeze({ ...controllerBudget }) } : {}),
  });
}

function normalizeAcceptance(value) {
  if (value === undefined) return undefined;
  try { return [...normalizeControllerAcceptanceSpecs(value)]; }
  catch (error) { fail(error instanceof Error ? error.message : "acceptance checks are invalid"); }
}

function normalizeNodes(nodes, { knownIds = [] } = {}) {
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 1000) fail("requires 1..1000 nodes");
  const ids = new Set();
  const known = new Set(knownIds);
  const normalized = nodes.map((node, index) => {
    if (!node || typeof node !== "object" || !ID.test(node.id ?? "") || typeof node.task !== "string" || !node.task.trim()) fail("node is invalid");
    if (node.task.length > 256 * 1024) fail("node task exceeds the bounded size");
    if (ids.has(node.id)) fail("node ids must be unique");
    ids.add(node.id);
    const dependsOn = node.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.some((id) => !ID.test(id)) || new Set(dependsOn).size !== dependsOn.length) fail("dependencies are invalid");
    const inputs = node.inputs ?? [];
    if (!Array.isArray(inputs) || inputs.some((id) => !ID.test(id)) || new Set(inputs).size !== inputs.length) fail("inputs are invalid");
    if (node.tier !== undefined && !TIER.has(node.tier)) fail("tier is invalid");
    const acceptance = normalizeAcceptance(node.acceptance);
    const recursion = node.recursion === undefined ? undefined : normalizeRecursivePolicy(node.recursion, { canaryEnabled: true });
    const capabilities = node.capabilities;
    if (capabilities !== undefined) {
      if (!Array.isArray(capabilities) || capabilities.length > 16
        || capabilities.some((capability) => typeof capability !== "string" || !capability || capability.length > 64)
        || new Set(capabilities).size !== capabilities.length) fail("capabilities are invalid");
    }
    // Node normalization is an allowlist, so a new contract axis must be carried here
    // explicitly: anything omitted is silently dropped and the stage quietly runs on defaults.
    const contract = node.contract !== undefined || node.work !== undefined || node.thinking !== undefined
      || node.route !== undefined || node.role !== undefined || node.skills !== undefined
      ? normalizeContract(node.contract ?? {
        work: node.work, thinking: node.thinking, route: node.route, role: node.role, skills: node.skills,
      })
      : undefined;
    return {
      id: node.id,
      task: node.task,
      dependsOn: [...dependsOn],
      inputs: [...inputs],
      admission: normalizeTaskAdmission(node, index),
      state: "pending",
      startedAttempts: 0,
      resumeCount: 0,
      ...(node.tier !== undefined ? { tier: node.tier } : {}),
      ...(capabilities !== undefined ? { capabilities: [...capabilities] } : {}),
      ...(acceptance ? { acceptance: structuredClone(acceptance) } : {}),
      ...(recursion ? { recursion: structuredClone(recursion) } : {}),
      ...(contract ? { contract: structuredClone(contract) } : {}),
    };
  });
  for (const node of normalized) {
    if (node.dependsOn.some((id) => (!ids.has(id) && !known.has(id)) || id === node.id)) fail("dependency is unknown or self-referential");
    if (node.inputs.some((id) => !node.dependsOn.includes(id))) fail("every input must also be a dependency");
  }
  const visiting = new Set();
  const visited = new Set(known);
  const byId = new Map(normalized.map((node) => [node.id, node]));
  const visit = (id) => {
    if (known.has(id)) return;
    if (visiting.has(id)) fail("dependency graph contains a cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
  assertIndependentNodeScopes(normalized);
  return normalized;
}

export function appendWorkflowNodes(root, jobId, nodes, { joins = [], proposalId, expectedRevision, proposalDigest, ownerSessionId, now = () => Date.now() } = {}) {
  const current = readJob(root, jobId);
  if (!current || current.kind !== "workflow") fail("workflow does not exist");
  requireOwner(current, ownerSession(ownerSessionId));
  if (isTerminalJobStatus(current.status)) fail("cannot append to a terminal workflow");
  if (!current.team?.dynamic || current.team.acceptingAppends !== true || current.team.sealed === true) fail("workflow is not accepting dynamic appends");
  if (current.status !== "queued" && current.status !== "running") fail("workflow is not running");
  if (current.deadlineAt !== undefined && now() >= current.deadlineAt) fail("workflow deadline has expired");
  const incoming = normalizeNodes(nodes, { knownIds: current.nodes.map((node) => node.id) });
  const additions = joins.map((join, index) => normalizeTeamJoin(join, index));
  const digest = teamProposalDigest(incoming, additions);
  if (proposalDigest !== undefined && proposalDigest !== digest) fail("proposal digest does not match canonical members and joins");
  if (proposalId !== undefined) {
    if (typeof proposalId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(proposalId)) fail("proposalId is invalid");
    const prior = current.team.proposals.find((proposal) => proposal.proposalId === proposalId);
    if (prior) {
      if (prior.digest !== digest) fail("proposal id was reused with a different digest");
      const reused = incoming.map((node) => {
        const existing = current.nodes.find((member) => member.admission.fingerprint === node.admission.fingerprint);
        if (!existing) fail("proposal replay lost its admitted member");
        return Object.freeze({ requestedId: node.id, existingId: existing.id, fingerprint: node.admission.fingerprint });
      });
      return Object.freeze({ job: current, added: Object.freeze([]), reused: Object.freeze(reused), joins: Object.freeze([]), proposalId, proposalDigest: digest, revision: current.team.revision, idempotentReplay: true });
    }
  }
  if (expectedRevision !== undefined && expectedRevision !== current.team.revision) fail(`workflow revision conflict: expected ${expectedRevision}, current ${current.team.revision}`);
  const admitted = admitTeamNodes(current.nodes, incoming, {
    budgets: current.team.budgets,
    appendCount: current.team.appendCount,
    concurrency: current.concurrency,
  });
  assertIndependentNodeScopes([...current.nodes,...admitted.added]);
  const additionIds = new Set(additions.map((join) => join.id));
  if (additionIds.size !== additions.length) fail("appended join ids must be unique");
  const existingJoinIds = new Set(current.team.joins.map((join) => join.id));
  if (additions.some((join) => existingJoinIds.has(join.id))) fail("join id already exists");
  const nextTeam = {
    ...current.team,
    revision: current.team.revision + 1,
    appendCount: current.team.appendCount + (admitted.added.length ? 1 : 0),
    usage: { ...current.team.usage, admittedMembers: current.nodes.length + admitted.added.length },
    joins: [...current.team.joins, ...additions],
    proposals: proposalId ? [...current.team.proposals, {
      proposalId,
      digest,
      status: "admitted",
      memberIds: admitted.added.map((node) => node.id),
      recordedAt: now(),
      decidedAt: now(),
    }] : current.team.proposals,
  };
  const nextNodes = [...current.nodes, ...admitted.added];
  validateTeamState(nextTeam, nextNodes);
  const revision = current.team.revision;
  const updated = updateJob(root, jobId, (job) => {
    if (isTerminalJobStatus(job.status) || job.team?.acceptingAppends !== true || job.team?.sealed === true) fail("workflow changed before append admission");
    if (job.team.revision !== revision) fail("workflow revision changed before append admission");
    return { ...job, nodes: nextNodes, team: nextTeam };
  }, now());
  if (!updated) fail("workflow disappeared during append admission");
  return Object.freeze({
    job: updated,
    added: Object.freeze(admitted.added.map((node) => structuredClone(node))),
    reused: admitted.reused,
    joins: Object.freeze(additions),
    proposalId,
    proposalDigest: digest,
    revision: nextTeam.revision,
  });
}

export function closeWorkflow(root, jobId, expectedRevision, now = () => Date.now(), ownerSessionId) {
  const updated = updateJob(root, jobId, (job) => {
    requireOwner(job, ownerSession(ownerSessionId));
    if (!job.team?.dynamic) fail("workflow is not dynamic");
    if (isTerminalJobStatus(job.status)) return job;
    if (expectedRevision !== undefined && expectedRevision !== job.team.revision) fail(`workflow revision conflict: expected ${expectedRevision}, current ${job.team.revision}`);
    return { ...job, team: { ...job.team, sealed: true, acceptingAppends: false, revision: job.team.revision + 1 } };
  }, now());
  if (!updated) fail("workflow does not exist");
  return updated;
}

/** Durable read-only dependency scheduler. Model routing and verification remain controller-owned. */
export class TaskOrchestrator {
  #root; #jobId; #run; #concurrency; #now; #verifyControllerResult;
  executionClaim = Object.freeze({ id: randomUUID(), pid: process.pid });
  constructor({ root, jobId, path, run, concurrency = 4, now = () => Date.now(), verifyControllerResult } = {}) {
    if (path !== undefined) {
      if (typeof path !== "string" || !isAbsolute(path) || !path.endsWith(".json")) fail("path must be an absolute json path");
      root = dirname(path);
      jobId = basename(path, ".json");
    }
    if (typeof root !== "string" || !isAbsolute(root)) fail("root must be absolute");
    if (typeof jobId !== "string" || !TASK_ID.test(jobId)) fail("jobId is invalid");
    if (typeof run !== "function") fail("run must be a function");
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) fail("concurrency must be 1..64");
    if (typeof now !== "function") fail("now must be a function");
    if (verifyControllerResult !== undefined && typeof verifyControllerResult !== "function") fail("verifyControllerResult must be a function");
    this.#root = root; this.#jobId = jobId; this.#run = run; this.#concurrency = concurrency; this.#now = now; this.#verifyControllerResult = verifyControllerResult;
  }

  initialize(nodes, metadata = {}) {
    const submittedAt = metadata.submittedAt ?? this.#now();
    const ownerSessionId = ownerSession(metadata.ownerSessionId);
    const normalizedNodes = normalizeNodes(nodes);
    let team = normalizeTeamMetadata({
      jobId: this.#jobId,
      rootId: metadata.rootId,
      dynamic: metadata.dynamic,
      acceptingAppends: metadata.acceptingAppends,
      budgets: metadata.budgets,
      joins: metadata.joins,
      concurrency: this.#concurrency,
    });
    const admitted = admitTeamNodes([], normalizedNodes, {
      budgets: team.budgets,
      concurrency: this.#concurrency,
    });
    if (admitted.reused.length) fail("initial workflow contains duplicate task identities");
    team = { ...team, usage: { ...team.usage, admittedMembers: admitted.added.length } };
    validateTeamState(team, admitted.added);
    const job = {
      schemaVersion: 1,
      jobId: this.#jobId,
      kind: "workflow",
      status: "queued",
      cwd: metadata.cwd ?? process.cwd(),
      ...(ownerSessionId === undefined ? {} : { ownerSessionId }),
      concurrency: this.#concurrency,
      nodes: admitted.added,
      team,
      submittedAt,
      updatedAt: submittedAt,
      ...(metadata.idempotencyKey ? { idempotencyKey: metadata.idempotencyKey } : {}),
      ...(metadata.deadlineAt ? { deadlineAt: metadata.deadlineAt } : {}),
      policyGeneration: metadata.policyGeneration ?? "unresolved",
      outputBudgetPolicy: metadata.outputBudgetPolicy ?? "metered_default_v2",
      inputBudgetPolicy: metadata.inputBudgetPolicy ?? "metered_default_v1",
    };
    return submitJob(this.#root, job);
  }

  state() { return readJob(this.#root, this.#jobId); }

  append(nodes, options = {}) {
    return appendWorkflowNodes(this.#root, this.#jobId, nodes, options);
  }

  close(expectedRevision, ownerSessionId) { return closeWorkflow(this.#root, this.#jobId, expectedRevision, this.#now, ownerSessionId); }

  async execute({ signal } = {}) {
    let state = this.state();
    if (!state?.nodes || state.kind !== "workflow") fail("not initialized");
    if (isTerminalJobStatus(state.status)) return state;
    const startedAt = state.startedAt ?? this.#now();
    state = structuredClone(updateJob(this.#root, this.#jobId, job => {
      if (isTerminalJobStatus(job.status)) return job;
      if (liveWorkflowOwner(job)) fail('workflow already has a live execution owner');
      return { ...job, status: job.status === 'cancellation_requested' ? job.status : 'running',
        executionClaim: this.executionClaim, startedAt, shutdownReplaySafe: undefined };
    }, this.#now()));
    if (isTerminalJobStatus(state.status)) return state;
    let byId = new Map(state.nodes.map((node) => [node.id, node]));
    const running = new Set();

    const persist = () => {
      state.updatedAt = this.#now();
      const local = structuredClone(state);
      const persisted = updateJob(this.#root, this.#jobId, (current) => {
        if (current.executionClaim?.id !== this.executionClaim.id) fail('workflow execution claim was superseded');
        if (isTerminalJobStatus(current.status)) return current;
        const localById = new Map(local.nodes.map((node) => [node.id, node]));
        const mergedNodes = current.nodes.map((node) => localById.get(node.id) ?? node);
        for (const node of local.nodes) if (!current.nodes.some((candidate) => candidate.id === node.id)) mergedNodes.push(node);
        const mergedTeam = current.team && local.team ? {
          ...local.team,
          ...current.team,
          revision: Math.max(local.team.revision ?? 0, current.team.revision ?? 0),
          appendCount: Math.max(local.team.appendCount ?? 0, current.team.appendCount ?? 0),
          joinStates: evaluateTeamJoins(current.team.joins, mergedNodes, { verifyControllerResult: this.#verifyControllerResult }),
          sealed: current.team.sealed === true || local.team.sealed === true,
          acceptingAppends: current.team.acceptingAppends === false || local.team.acceptingAppends === false ? false : true,
          usage: {
            admittedMembers: Math.max(local.team.usage?.admittedMembers ?? 0, current.team.usage?.admittedMembers ?? 0),
            startedAttempts: Math.max(local.team.usage?.startedAttempts ?? 0, current.team.usage?.startedAttempts ?? 0),
            outputTokens: Math.max(local.team.usage?.outputTokens ?? 0, current.team.usage?.outputTokens ?? 0),
          },
          proposals: current.team.revision > local.team.revision ? current.team.proposals : local.team.proposals,
          joins: current.team.appendCount > local.team.appendCount ? current.team.joins : local.team.joins,
        } : local.team ?? current.team;
        const mergedLocal = { ...local, nodes: mergedNodes, ...(mergedTeam ? { team: mergedTeam } : {}) };
        if (current.status !== "cancellation_requested") return mergedLocal;
        if (local.status === "cancelled") return local;
        const merged = {
          ...mergedLocal,
          status: "cancellation_requested",
          cancelRequestedAt: current.cancelRequestedAt,
        };
        delete merged.completedAt;
        return merged;
      }, state.updatedAt);
      if (!persisted) fail("durable job disappeared during execution");
      if (persisted.status === "cancellation_requested") {
        state.status = "cancellation_requested";
        state.cancelRequestedAt = persisted.cancelRequestedAt;
        delete state.completedAt;
      }
      state.updatedAt = persisted.updatedAt;
      state.status = persisted.status;
      if (persisted.startedAt !== undefined) state.startedAt = persisted.startedAt;
      if (persisted.team) state.team = structuredClone(persisted.team);
      const localIds = new Set(state.nodes.map((node) => node.id));
      for (const node of persisted.nodes) if (!localIds.has(node.id)) state.nodes.push(structuredClone(node));
      byId = new Map(state.nodes.map((node) => [node.id, node]));
      return persisted;
    };
    const launch = async (node) => {
      if (state.budgetAccountingUncertain) {
        node.state = "failed"; node.error = "remaining root budget is unknown"; persist(); return;
      }
      if (state.team && state.team.usage.startedAttempts >= state.team.budgets.maxAttempts) {
        node.state = "failed";
        node.error = "root team maxAttempts budget exceeded";
        persist();
        return;
      }
      node.state = "running";
      delete node.error;
      delete node.result;
      persist();
      try {
        const attemptBudget = state.team ? Object.freeze({
          acquire: () => {
            let granted = false;
            const charged = updateJob(this.#root, this.#jobId, current => {
              const member = current.nodes.find(n => n.id === node.id);
              const max = Math.min(node.contract?.work?.maxAttempts ?? 8, node.recursion?.maxAttempts ?? 32);
              if (signal?.aborted || current.status !== 'running' || current.resumePending
                || current.executionClaim?.id !== this.executionClaim.id
                || (current.deadlineAt !== undefined && this.#now() >= current.deadlineAt)
                || !member || (member.resumeCount ?? 0) !== (node.resumeCount ?? 0)
                || !Number.isSafeInteger(member.startedAttempts) || member.startedAttempts >= max
                || current.team.usage.startedAttempts >= current.team.budgets.maxAttempts) return current;
              member.startedAttempts++;
              current.team.usage.startedAttempts++;
              granted = true;
              return current;
            }, this.#now());
            if (charged) {
              state.team = structuredClone(charged.team);
              state.updatedAt = charged.updatedAt;
              node.startedAttempts = charged.nodes.find(n => n.id === node.id)?.startedAttempts;
            }
            return Object.freeze({ granted });
          },
        }) : undefined;
        const remainingOutputTokens = state.team?.budgets.maxOutputTokens === undefined
          ? undefined
          : state.team.budgets.maxOutputTokens - state.team.usage.outputTokens;
        if (remainingOutputTokens !== undefined && remainingOutputTokens < 1) {
          node.state = "failed";
          node.error = "root team maxOutputTokens budget exceeded";
          persist();
          return;
        }
        const inputResults = node.inputs.map((fromNode) => Object.freeze({
          fromNode,
          result: structuredClone(byId.get(fromNode).result),
        }));
        const result = await this.#run(Object.freeze({
          ...structuredClone(node),
          inputResults: Object.freeze(inputResults),
          ...(attemptBudget ? { attemptBudget } : {}),
          ...(remainingOutputTokens !== undefined ? { controllerBudget: { maxOutputTokens: remainingOutputTokens } } : {}),
        }));
        // Preserve the terminal artifact even when accounting refuses completion.
        node.result = result;
        // Joined terminal output survives shutdown; interruption never refunds consumed tokens.
        const usageKnown = Number.isSafeInteger(result?.usage?.output) && result.usage.output >= 0;
        const outputTokens = usageKnown ? result.usage.output : 0;
        if (!usageKnown && state.team?.budgets.maxOutputTokens !== undefined) state.budgetAccountingUncertain = true;
        if (state.team) state.team = { ...state.team, usage: { ...state.team.usage, outputTokens: state.team.usage.outputTokens + outputTokens } };
        const settled = ['completed','blocked','handback'].includes(result?.status);
        if (signal?.aborted && !settled) {
          const cannotResume = !["cancel", "deadline"].includes(signal.reason)
            && (storedInputCap(state) !== undefined || storedOutputCap(state) !== undefined || state.budgetAccountingUncertain);
          node.state = cannotResume ? "failed" : "pending";
          if (cannotResume) node.error = "interrupted capped node cannot safely replenish its budget";
        } else if (state.budgetAccountingUncertain) {
          node.state = "failed"; node.error = "root output usage is unavailable";
        } else {
          if (state.team?.budgets.maxOutputTokens !== undefined && state.team.usage.outputTokens > state.team.budgets.maxOutputTokens) {
            node.state = "failed";
            node.error = "root team maxOutputTokens budget exceeded";
          } else node.state = result?.status === "completed" ? "completed" : "failed";
        }
      } catch (error) {
        if (state.team?.budgets.maxOutputTokens !== undefined) state.budgetAccountingUncertain = true;
        const capped = storedInputCap(state) !== undefined || storedOutputCap(state) !== undefined || state.budgetAccountingUncertain;
        if (signal?.aborted && !capped) node.state = "pending";
        else {
          node.state = "failed";
          node.error = error instanceof Error ? error.message : "runner failed";
        }
      }
      persist();
    };

    while (true) {
      const durable = this.state();
      if (durable && durable.updatedAt > state.updatedAt) {
        state = structuredClone(durable);
        byId = new Map(state.nodes.map((node) => [node.id, node]));
      }
      if (signal?.aborted || state.status === "cancellation_requested") break;
      if (state.deadlineAt !== undefined && this.#now() >= state.deadlineAt) break;
      for (const node of state.nodes) {
        if (node.state === "pending" && node.dependsOn.some((id) => ["failed", "blocked"].includes(byId.get(id).state))) node.state = "blocked";
      }
      const ready = state.nodes.filter((node) => node.state === "pending" && node.dependsOn.every((id) => byId.get(id).state === "completed"));
      const parallelLimit = state.team?.budgets.maxParallel ?? this.#concurrency;
      while (ready.length && running.size < parallelLimit && !signal?.aborted) {
        const promise = launch(ready.shift()).finally(() => running.delete(promise));
        running.add(promise);
      }
      if (state.team) state.team = { ...state.team, joinStates: evaluateTeamJoins(state.team.joins, state.nodes, { verifyControllerResult: this.#verifyControllerResult }) };
      persist();
      if (!running.size) {
        const current = this.state();
        const open = current?.team?.dynamic === true && current.team.acceptingAppends === true
          && current.status === "running" && (current.deadlineAt === undefined || this.#now() < current.deadlineAt);
        if (open) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        break;
      }
      await Promise.race(running);
    }
    if (running.size) await Promise.allSettled([...running]);

    const cancellationRequested = this.state()?.status === "cancellation_requested";
    const deadlineExpired = state.deadlineAt !== undefined && this.#now() >= state.deadlineAt;
    if (signal?.aborted || cancellationRequested || deadlineExpired) {
      for (const node of state.nodes) if (node.state === "running") node.state = "pending";
      const reason = signal?.reason;
      if (cancellationRequested || reason === "cancel") {
        state.status = "cancelled";
        state.completedAt = this.#now();
        state.terminalReason = "cancelled by controller";
      } else if (deadlineExpired || reason === "deadline") {
        state.status = "expired";
        state.completedAt = this.#now();
        state.terminalReason = "workflow deadline expired";
      } else {
        state.status = "queued";
        state.shutdownReplaySafe = !state.budgetAccountingUncertain;
        state.terminalReason = "paused for controller shutdown";
      }
      persist();
      return Object.freeze(structuredClone(state));
    }

    const incomplete = state.nodes.filter((node) => node.state !== "completed");
    const joinStates = state.team ? evaluateTeamJoins(state.team.joins, state.nodes, { verifyControllerResult: this.#verifyControllerResult }) : [];
    if (state.team) state.team = { ...state.team, joinStates };
    const unresolvedJoins = joinStates.filter((join) => join.status !== "accepted");
    state.status = incomplete.length || unresolvedJoins.length ? "failed" : "completed";
    state.completedAt = this.#now();
    state.terminalReason = incomplete.length
      ? "one or more workflow nodes failed or were blocked"
      : unresolvedJoins.length
        ? "one or more team joins were not semantically accepted"
        : "all workflow nodes and joins completed";
    persist();
    // A cancellation can arrive between the pre-terminal status check and the terminal write.
    // Preserve it monotonically instead of returning a non-terminal cancellation_requested job.
    if (state.status === "cancellation_requested") {
      state.status = "cancelled";
      state.completedAt = this.#now();
      state.terminalReason = "cancelled by controller";
      persist();
    }
    return Object.freeze(structuredClone(state));
  }
}
