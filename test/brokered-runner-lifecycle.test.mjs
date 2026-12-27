import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BrokeredChildRunner } from "../src/brokered-runner.mjs";

const MODEL = { provider: "broker-fake", modelId: "lease-fake" };

test("the production watchdog allows long provider-side reasoning silence", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-default-watchdog-"));
  try {
    const runner = new BrokeredChildRunner({
      resolver: { async resolve() { return { action: "deny", reason: "unused" }; } },
      sessionsRoot: join(root, "sessions"),
    });
    assert.equal(runner.noProgressTimeoutMs, 10 * 60_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every attempt is tracked while its lease lives, but only a completed one is verified", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-lifecycle-"));
  const tracks = [];
  const closes = [];
  const healthy = [];
  let resolved = 0;
  let spawned = 0;
  const resolver = {
    async resolve(request) {
      const attempt = ++resolved;
      return {
        action: "allow",
        resource: { id: `provider/model-${attempt}` },
        resolvedModel: MODEL,
        selection: { modelTier: "cheap", preferenceSource: "auto" },
        policy: {
          policyId: `lease-${attempt}`,
          agentDir: root,
          environment: {},
          async onChildSessionOpened() {},
          async onBeforeChildAbandoned() {},
          async onProviderSucceeded() { healthy.push(`provider/model-${attempt}`); },
          async trackForVerification() { tracks.push(attempt); return { status: "tracked" }; },
          async onChildSessionClosed(result) { closes.push({ attempt, status: result.status, attempts: result.attempts, text: result.text }); return { status: "released" }; },
        },
      };
    },
    async reportProviderRateLimited() {},
  };
  const spawnChild = async () => {
    const attempt = ++spawned;
    const message = attempt === 1
      ? { stopReason: "error", errorMessage: "429 rate limit" }
      : { stopReason: "stop", content: [{ type: "text", text: "done" }] };
    return {
      resolved: MODEL,
      session: {
        usage: { input: 10, output: 5 },
        latestAssistantMessage: message,
        async prompt() {},
        async dispose() {},
      },
    };
  };
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild });
    const result = await runner.run({
      childId: "logical-task",
      promptDigest: "a".repeat(64),
      model: MODEL,
      cwd: root,
      prompt: "do work",
      trackForVerification: true,
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.route.map((hop) => hop.outcome), ["rate_limited", "completed"]);
    // Tracking happens at handoff because the child releases its own lease when it exits, so a
    // post-run write would arrive too late. Tracking is bookkeeping, not acceptance: the failed
    // route requeues the task and only the completed route is closed toward verification.
    assert.deepEqual(tracks, [1, 2], "each attempt registers its own live lease");
    assert.deepEqual(closes, [
      { attempt: 1, status: "failed", attempts: 1, text: undefined },
      { attempt: 2, status: "completed", attempts: 2, text: "done" },
    ]);
    assert.deepEqual(healthy, ["provider/model-2"], "a completed child must rehabilitate the route it proved live");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('task-selected native effort reaches the actual child spec only on an auto contract',async t=>{
  const root=mkdtempSync(join(tmpdir(),'runner-task-effort-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const launches=[];
  let level='high',comparison='model_only';
  const resolver={async resolve(){return {action:'allow',selectedThinking:level,
    selection:{autoThinking:level,comparison,protocol:'0123456789abcdef',modelTier:'frontier',billingPool:'native_subscription'},
    resource:{id:'openai-codex/gpt-77'},resolvedModel:{provider:'openai-codex',modelId:'gpt-77'},
    childModel:{provider:'broker-proxy',modelId:'gpt-77'},
    policy:{policyId:'auto-high',agentDir:root,environment:{},async onChildSessionOpened(){},
      async onBeforeChildAbandoned(){},async onChildSessionClosed(){return {status:'released'};}}};}};
  const spawnChild=async({spec})=>{launches.push(spec.thinkingLevel);return {resolved:{...MODEL,thinkingLevel:spec.thinkingLevel},
    session:{usage:{input:1,output:1},latestAssistantMessage:{stopReason:'stop',content:[{type:'text',text:'done'}]},
      async prompt(){},async dispose(){}}};};
  const runner=new BrokeredChildRunner({resolver,sessionsRoot:join(root,'sessions'),spawnChild});
  const run=(mode,tier='standard')=>runner.run({childId:'task-'+mode+'-'+tier+'-'+level,promptDigest:'a'.repeat(64),cwd:root,prompt:'read',thinkingLevel:'off',
    capabilityRequest:{modelTier:tier,routingRouteMode:'auto',routingThinkingMode:mode,routingRequestedThinking:'off'},maxAttempts:1});
  const result=await run('auto');
  assert.equal(result.status,'completed');assert.equal(result.requestedThinking,'off');
  assert.equal(result.resolved.thinkingLevel,'high');
  assert.equal((await run('off')).status,'failed');assert.equal((await run('inherit')).status,'failed');
  level='max';
  assert.equal((await run('auto','frontier')).status,'failed','a model-only measurement cannot raise effort to max');
  comparison='model_effort';
  assert.equal((await run('auto')).status,'failed','no extended automatic effort on standard');
  assert.equal((await run('auto','frontier')).status,'completed');
  assert.deepEqual(launches,['high','max']);
});

test("controller-selected active low reaches the child while an explicit high request cannot be overridden",async()=>{
  const root=mkdtempSync(join(tmpdir(),"runner-active-effort-"));
  const launches=[],abandoned=[];
  const resolver={async resolve(){return {action:"allow",selectedThinking:"low",resource:{id:"openai-codex-account-8/gpt-5.6-sol"},
    resolvedModel:{provider:"openai-codex-account-8",modelId:"gpt-5.6-sol"},
    selection:{jevActive:{applied:true,requestedThinking:"off",recommendedThinking:"low"}},
    policy:{policyId:"active-low",agentDir:root,environment:{},
      async onChildSessionOpened(){},async onBeforeChildAbandoned(){abandoned.push("abandoned");},
      async onChildSessionClosed(){return {status:"released"};}}};}};
  const spawnChild=async({spec})=>{launches.push(spec.thinkingLevel);return {resolved:{...MODEL,thinkingLevel:spec.thinkingLevel},
    session:{usage:{input:1,output:1},latestAssistantMessage:{stopReason:"stop",content:[{type:"text",text:"done"}]},
      async prompt(){},async dispose(){}}};};
  try{
    const runner=new BrokeredChildRunner({resolver,sessionsRoot:join(root,"sessions"),spawnChild});
    const active=await runner.run({childId:"active-low",promptDigest:"a".repeat(64),cwd:root,prompt:"read",thinkingLevel:"off",
      capabilityRequest:{routingRouteMode:"auto",routingThinkingMode:"auto",routingRequestedThinking:"off"},maxAttempts:1});
    assert.equal(active.status,"completed");assert.deepEqual(launches,["low"]);
    assert.equal(active.requestedThinking,"off");assert.equal(active.resolved.thinkingLevel,"low");
    const explicit=await runner.run({childId:"explicit-high",promptDigest:"b".repeat(64),cwd:root,prompt:"read",thinkingLevel:"high",
      capabilityRequest:{routingRouteMode:"auto",routingThinkingMode:"high",routingRequestedThinking:"high"},maxAttempts:1});
    assert.equal(explicit.status,"failed");
    assert.deepEqual(launches,["low"],"a bad resolver hint must not lower an explicit effort request");
    assert.equal(abandoned.length,1,"a rejected hint releases its unhanded lease");
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("abort while a resolver ignores its signal releases its lease before any child is spawned",async()=>{
  const root=mkdtempSync(join(tmpdir(),"runner-cancel-handoff-"));
  let releaseResolve,announceResolve,spawned=0,released=0;
  const resolving=new Promise(resolve=>{releaseResolve=resolve});
  const entered=new Promise(resolve=>{announceResolve=resolve});
  const resolver={async resolve(){announceResolve();await resolving;
    return {action:"allow",resource:{id:"provider/leased"},resolvedModel:MODEL,
      policy:{policyId:"late-lease",agentDir:root,environment:{},
        async onBeforeChildAbandoned(){released++;},async onChildSessionOpened(){},
        async onChildSessionClosed(){return {status:"released"}}}};}};
  const runner=new BrokeredChildRunner({resolver,sessionsRoot:join(root,"sessions"),
    spawnChild:async()=>{spawned++;throw Error("cancelled child must never start")}});
  try{
    const pending=runner.run({childId:"cancel-handoff",promptDigest:"a".repeat(64),cwd:root,prompt:"read",maxAttempts:1});
    await entered;
    await runner.abort("cancel-handoff");
    releaseResolve();
    const result=await pending;
    assert.equal(result.status,"aborted");
    assert.equal(spawned,0);
    assert.equal(released,1,"the controller must release its unhanded lease exactly once");
  }finally{releaseResolve?.();await runner.dispose();rmSync(root,{recursive:true,force:true});}
});

test("runner enforces cumulative output across failover and adopts the controller attempt cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-budget-"));
  let spawned = 0;
  const closed = [];
  const resolver = {
    async resolve(request) {
      return {
        action: "allow", resource: { id: `provider/model-${request.childId}` }, resolvedModel: MODEL,
        policy: {
          policyId: `budget-${request.childId}`, agentDir: root, environment: {},
          authorizationPolicy: { budget: { maxInputTokens: 100, maxOutputTokens: 6, maxAttempts: 4, enforcement: { input: "hard", output: "hard" } } },
          async onChildSessionOpened() {}, async onBeforeChildAbandoned() {},
          async onChildSessionClosed(result) { closed.push(result.status); return { status: "released" }; },
        },
      };
    },
    async reportProviderRateLimited() {},
  };
  const spawnChild = async () => {
    const attempt = ++spawned;
    return {
      resolved: MODEL,
      session: {
        usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, turns: 1 },
        latestAssistantMessage: attempt === 1
          ? { stopReason: "error", errorMessage: "429 rate limit" }
          : { stopReason: "stop", content: [{ type: "text", text: "done" }] },
        async prompt() {}, async dispose() {},
      },
    };
  };
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild });
    const result = await runner.run({ childId: "budget-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 8 });
    assert.equal(result.status, "failed");
    assert.match(result.error, /cumulative output budget exceeded/);
    assert.equal(spawned, 2, "the second route is attempted before the cumulative cap rejects the result");
    assert.deepEqual(result.usage, { input: 20, output: 8, cacheRead: 0, cacheWrite: 0, turns: 2 });
    assert.deepEqual(closed, ["failed", "failed"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("temporary broker capacity waits for the live account instead of consuming an attempt", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-capacity-wait-"));
  let resolutions = 0;
  let delays = 0;
  const waitSnapshots = [];
  let runner;
  const resolver = {
    async resolve() {
      resolutions += 1;
      if (resolutions < 3) return { action: "deny", reason: "compatible broker capacity is temporarily busy" };
      return {
        action: "allow", resource: { id: "cursor/composer", capacityGroup: "G-cursor" }, resolvedModel: MODEL,
        policy: {
          policyId: "lease-capacity", agentDir: root, environment: {},
          async onChildSessionOpened() {}, async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
  };
  const spawnChild = async () => ({
    resolved: MODEL,
    session: {
      usage: { input: 1, output: 1 },
      latestAssistantMessage: { stopReason: "stop", content: [{ type: "text", text: "capacity recovered" }] },
      async prompt() {}, async dispose() {},
    },
  });
  try {
    runner = new BrokeredChildRunner({
      resolver, sessionsRoot: join(root, "sessions"), spawnChild,
      delay: async () => { delays += 1; waitSnapshots.push(runner.activeAttempts()[0]); },
      capacityWaitMs: 5_000, capacityRetryMs: 1,
    });
    const result = await runner.run({
      childId: "capacity-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 1,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.text, "capacity recovered");
    assert.equal(result.route.length, 1, "capacity contention must not consume route attempts");
    assert.equal(result.route[0].attempt, 1);
    assert.equal(resolutions, 3);
    assert.equal(delays, 2);
    assert.equal(waitSnapshots.length, 2);
    assert.ok(waitSnapshots.every((snapshot) => snapshot.state === "waiting_capacity"));
    assert.ok(waitSnapshots.every((snapshot) => snapshot.resourceId === undefined));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("real progress resets the watchdog while the absolute attempt ceiling stays separate", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-progress-"));
  let listener;
  const resolver = {
    async resolve() {
      return {
        action: "allow", resource: { id: "provider/model" }, resolvedModel: MODEL,
        policy: {
          policyId: "lease", agentDir: root, environment: {},
          async onChildSessionOpened() {}, async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
  };
  const spawnChild = async () => ({
    resolved: MODEL,
    session: {
      usage: { input: 1, output: 1 },
      latestAssistantMessage: { stopReason: "stop", content: [{ type: "text", text: "done" }] },
      subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
      async prompt() {
        await new Promise((resolve) => setTimeout(resolve, 600)); listener?.({ type: "message_update" });
        await new Promise((resolve) => setTimeout(resolve, 600)); listener?.({ type: "tool_execution_update" });
        await new Promise((resolve) => setTimeout(resolve, 300));
      },
      async abort() {}, async dispose() {},
    },
  });
  try {
    const runner = new BrokeredChildRunner({
      resolver, sessionsRoot: join(root, "sessions"), spawnChild,
      noProgressTimeoutMs: 1_000, attemptMaxRunMs: 2_500,
    });
    const result = await runner.run({ childId: "progress-task", promptDigest: "a".repeat(64), model: MODEL, cwd: root, prompt: "work", maxAttempts: 1 });
    assert.equal(result.status, "completed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("active attempt projection reports actual route, effort, usage and positive progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-fleet-"));
  const fleetListeners = new Set();
  let now = 10_000;
  let releasePrompt;
  let markPromptStarted;
  const promptStarted = new Promise((resolve) => { markPromptStarted = resolve; });
  const promptReleased = new Promise((resolve) => { releasePrompt = resolve; });
  const resolver = {
    async resolve() {
      return {
        action: "allow",
        resource: { id: "openai-codex-account-4/gpt-5.6-sol", capacityGroup: "G-openai-4" },
        resolvedModel: { provider: "openai-codex-account-4", modelId: "gpt-5.6-sol" },
        selection: { modelTier: "frontier", preferenceSource: "owner" },
        policy: {
          policyId: "lease-fleet", agentDir: root, environment: {},
          async onChildSessionOpened() {}, async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
  };
  const spawnChild = async () => ({
    resolved: { provider: "openai-codex-account-4", modelId: "gpt-5.6-sol", thinkingLevel: "low", tools: ["read"] },
    session: {
      usage: { input: 33, output: 7, cacheRead: 4, cacheWrite: 0, turns: 1 },
      latestAssistantMessage: { stopReason: "stop", content: [{ type: "text", text: "done" }] },
      subscribe(fn) { fleetListeners.add(fn); return () => fleetListeners.delete(fn); },
      async prompt() { markPromptStarted(); await promptReleased; },
      async abort() {}, async dispose() {},
    },
  });
  try {
    const runner = new BrokeredChildRunner({
      resolver, sessionsRoot: join(root, "sessions"), spawnChild, now: () => now,
      noProgressTimeoutMs: 10_000, attemptMaxRunMs: 20_000,
    });
    const completion = runner.run({
      childId: "fleet-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 1,
      thinkingLevel: "off",
      fleet: { logicalId: "workflow-1/review", rootId: "workflow-1", workflowId: "workflow-1", nodeId: "review", kind: "workflow_node", role: "worker" },
    });
    await promptStarted;
    let [attempt] = runner.activeAttempts();
    assert.equal(attempt.logicalId, "workflow-1/review");
    assert.equal(attempt.resourceId, "openai-codex-account-4/gpt-5.6-sol");
    assert.equal(attempt.provider, "openai-codex-account-4");
    assert.equal(attempt.modelId, "gpt-5.6-sol");
    assert.equal(attempt.requestedThinking, "off");
    assert.equal(attempt.effectiveThinking, "low");
    assert.equal(attempt.state, "running");
    assert.deepEqual(attempt.usage, { input: 33, output: 7, cacheRead: 4, cacheWrite: 0, turns: 1 });

    now = 12_000;
    for (const notify of fleetListeners) notify({ type: "tool_execution_end" });
    [attempt] = runner.activeAttempts();
    assert.equal(attempt.lastProgressAt, 12_000);
    assert.equal(attempt.lastEventType, "tool_execution_end");
    now = 13_000;
    for (const notify of fleetListeners) notify({ type: "agent_settled" });
    [attempt] = runner.activeAttempts();
    assert.equal(attempt.lastEventAt, 13_000);
    assert.equal(attempt.lastEventType, "agent_settled");
    assert.equal(attempt.lastProgressAt, 12_000, "lifecycle chatter must not fake useful progress");

    releasePrompt();
    const result = await completion;
    assert.equal(result.status, "completed");
    assert.deepEqual(runner.activeAttempts(), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("abort by logical child id reaches the active failover retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-abort-retry-"));
  let resolution = 0;
  let spawn = 0;
  let aborted = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  const resolver = {
    async resolve() {
      const id = ++resolution;
      return {
        action: "allow",
        resource: { id: `provider/model-${id}`, capacityGroup: `group-${id}` },
        resolvedModel: MODEL,
        policy: {
          policyId: `lease-${id}`, agentDir: root, environment: {},
          async onChildSessionOpened() {}, async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
    async reportProviderRateLimited() {},
  };
  const spawnChild = async () => {
    const number = ++spawn;
    if (number === 1) return {
      resolved: MODEL,
      session: {
        usage: { input: 1, output: 0 },
        latestAssistantMessage: { stopReason: "error", errorMessage: "429 rate limit" },
        async prompt() {}, async abort() {}, async dispose() {},
      },
    };
    return {
      resolved: MODEL,
      session: {
        usage: { input: 1, output: 0 }, latestAssistantMessage: undefined,
        async prompt() { await retryGate; },
        async abort() { aborted += 1; releaseRetry(); },
        async dispose() {},
      },
    };
  };
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild });
    const completion = runner.run({
      childId: "logical-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 2,
    });
    for (let i = 0; i < 100 && runner.activeAttempts()[0]?.attemptId !== "logical-task-r2"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(runner.activeAttempts()[0]?.attemptId, "logical-task-r2");
    await runner.abort("logical-task");
    assert.equal(aborted, 1);
    const result = await completion;
    assert.notEqual(result.status, "completed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("disposing during capacity wait clears volatile fleet state and prevents later spawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-dispose-wait-"));
  let releaseDelay;
  let spawned = 0;
  try {
    const runner = new BrokeredChildRunner({
      resolver: { async resolve() { return { action: "deny", reason: "compatible broker capacity is temporarily busy" }; } },
      sessionsRoot: join(root, "sessions"),
      spawnChild: async () => { spawned += 1; throw new Error("must not spawn"); },
      delay: async () => new Promise((resolve) => { releaseDelay = resolve; }),
      capacityWaitMs: 60_000, capacityRetryMs: 60_000,
    });
    const completion = runner.run({
      childId: "capacity-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 1,
    });
    for (let i = 0; i < 100 && runner.activeAttempts()[0]?.state !== "waiting_capacity"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(runner.activeAttempts()[0]?.state, "waiting_capacity");
    await runner.dispose();
    assert.deepEqual(runner.activeAttempts(), []);
    releaseDelay();
    const result = await completion;
    assert.equal(result.status, "aborted");
    assert.equal(spawned, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("abort during a capacity wait stops the run instead of paying for a later slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-abort-capacity-"));
  let releaseDelay;
  let spawned = 0;
  try {
    const runner = new BrokeredChildRunner({
      resolver: { async resolve() { return { action: "deny", reason: "compatible broker capacity is temporarily busy" }; } },
      sessionsRoot: join(root, "sessions"),
      spawnChild: async () => { spawned += 1; throw new Error("must not spawn"); },
      delay: async () => new Promise((resolve) => { releaseDelay = resolve; }),
      capacityWaitMs: 60_000, capacityRetryMs: 60_000,
    });
    const completion = runner.run({
      childId: "cancel-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 1,
    });
    for (let i = 0; i < 100 && runner.activeAttempts()[0]?.state !== "waiting_capacity"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(runner.activeAttempts()[0]?.state, "waiting_capacity");
    await runner.abort("cancel-task");
    releaseDelay();
    const result = await completion;
    assert.equal(result.status, "aborted");
    assert.match(result.error, /aborted before a child was launched/);
    assert.equal(spawned, 0);
    assert.deepEqual(runner.activeAttempts(), []);
    // An abort recorded for a finished id must not pre-kill a later run that reuses it.
    await runner.abort("cancel-task");
    const replay = runner.run({
      childId: "cancel-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 1,
    });
    for (let i = 0; i < 100 && runner.activeAttempts()[0]?.state !== "waiting_capacity"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(runner.activeAttempts()[0]?.state, "waiting_capacity", "a stale abort must not kill a reused id");
    await runner.dispose();
    releaseDelay();
    await replay;
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cancel between the capacity grant and the handle stops the newborn child and frees its lease", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-abort-postacquire-"));
  let abandoned = 0;
  let aborts = 0;
  let releaseSpawn, spawnEntered;
  const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });
  const enteredSpawn = new Promise((resolve) => { spawnEntered = resolve; });
  let releaseResolve;
  const resolveGate = new Promise((resolve) => { releaseResolve = resolve; });
  let resolveEntered;
  const entered = new Promise((resolve) => { resolveEntered = resolve; });
  const resolver = {
    async resolve() {
      resolveEntered();
      await resolveGate;
      return {
        action: "allow",
        resource: { id: "provider/model", capacityGroup: "group" },
        resolvedModel: MODEL,
        policy: {
          policyId: "lease-1", agentDir: root, environment: {},
          async onChildSessionOpened() {},
          async onBeforeChildAbandoned() { abandoned += 1; },
          async onChildSessionClosed() { throw Error("no handoff can occur after cancellation"); },
        },
      };
    },
  };
  const spawnChild = async () => {
    spawnEntered();await spawnGate;
    return {resolved: MODEL,session: {
      usage: { input: 1, output: 0 }, latestAssistantMessage: undefined,
      async prompt() { throw Error("cancelled child must not receive a prompt"); },
      async abort() { aborts += 1; }, async dispose() {},
    }};
  };
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild });
    const completion = runner.run({
      childId: "post-acquire", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 1,
    });
    await entered;
    releaseResolve();
    await enteredSpawn;
    await runner.abort("post-acquire");
    releaseSpawn();
    const result = await completion;
    assert.equal(result.status, "aborted");
    assert.match(result.error, /aborted before a child was launched/);
    assert.equal(aborts, 1, "the newborn but unhanded child must be aborted");
    assert.equal(abandoned, 1, "the unhanded lease must be released exactly once");
    assert.deepEqual(runner.activeAttempts(), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a revoked handoff callback closes the newborn child without sending a prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-revoked-handoff-"));
  let prompted = 0, aborted = 0, disposed = 0, abandoned = 0;
  try {
    const runner = new BrokeredChildRunner({
      resolver: { async resolve() { return {
        action: "allow", resource: { id: "provider/model" }, resolvedModel: MODEL,
        policy: {
          policyId: "lease-1", agentDir: root, environment: {},
          async onChildSessionOpened() { return { status: "revoked" }; },
          async onBeforeChildAbandoned() { abandoned++; },
          async onChildSessionClosed() { throw Error("revoked work must not hand off"); },
        },
      }; } },
      sessionsRoot: join(root, "sessions"),
      spawnChild: async () => ({ resolved: MODEL, session: {
        usage: { input: 0, output: 0 }, latestAssistantMessage: undefined,
        async prompt() { prompted++; },
        async abort() { aborted++; },
        async dispose() { disposed++; },
      } }),
    });
    const result = await runner.run({ childId: "revoked", promptDigest: "a".repeat(64),
      cwd: root, prompt: "work", maxAttempts: 1 });
    assert.equal(result.status, "failed");
    assert.equal(prompted, 0, "a revoked active policy must never reach the provider");
    assert.equal(abandoned, 1, "release the unhanded lease exactly once");
    assert.equal(aborted, 1);assert.equal(disposed, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("dispose waits for a launch already past admission instead of orphaning it", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-dispose-inflight-"));
  let disposed = 0, abandoned = 0;
  let releaseSpawn, spawnEntered;
  const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });
  const enteredSpawn = new Promise((resolve) => { spawnEntered = resolve; });
  let releaseResolve;
  const resolveGate = new Promise((resolve) => { releaseResolve = resolve; });
  let resolveEntered;
  const entered = new Promise((resolve) => { resolveEntered = resolve; });
  const resolver = {
    async resolve() {
      resolveEntered();
      await resolveGate;
      return {
        action: "allow",
        resource: { id: "provider/model", capacityGroup: "group" },
        resolvedModel: MODEL,
        policy: {
          policyId: "lease-1", agentDir: root, environment: {},
          async onChildSessionOpened() { throw Error("disposed before handoff"); },
          async onBeforeChildAbandoned() { abandoned += 1; },
          async onChildSessionClosed() { throw Error("disposed before handoff"); },
        },
      };
    },
  };
  const spawnChild = async () => {
    spawnEntered();await spawnGate;
    return {resolved: MODEL,session: {
      usage: { input: 1, output: 0 }, latestAssistantMessage: undefined,
      async prompt() { throw Error("disposed child must not receive a prompt"); },
      async abort() {}, async dispose() { disposed += 1; },
    }};
  };
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild });
    const completion = runner.run({
      childId: "inflight", promptDigest: "a".repeat(64), cwd: root, prompt: "work", maxAttempts: 1,
    });
    await entered;
    assert.equal(runner.hasLiveWork(), true, "lease selection is live work before a handle exists");
    releaseResolve();
    await enteredSpawn;
    assert.equal(runner.hasLiveWork(), true, "an in-flight spawn must not be treated as an orphan");
    let settled = false;
    const disposal = runner.dispose().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(settled, false, "dispose must drain a child construction already in flight");
    releaseSpawn();
    await disposal;
    assert.equal(disposed, 1);
    assert.equal(abandoned, 1);
    assert.deepEqual(runner.activeAttempts(), []);
    const result = await completion;
    assert.equal(result.status, "aborted");
    assert.equal(runner.hasLiveWork(), false, "drained shutdown releases live-work ownership");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("requested effort and role framing reach the child without widening its authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-contract-"));
  let launched;
  const resolver = {
    async resolve(request) {
      launched = { requestedModel: request.model };
      return {
        action: "allow",
        resource: { id: "provider/model", capacityGroup: "group" },
        resolvedModel: MODEL,
        policy: {
          policyId: "lease-1", agentDir: root, environment: {}, promptRules: "LEASE RULES",
          async onChildSessionOpened() {}, async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
  };
  const spawnChild = async ({ spec }) => {
    launched = { ...launched, spec };
    return {
      resolved: { ...MODEL, thinkingLevel: spec.thinkingLevel },
      session: {
        usage: { input: 1, output: 1 }, latestAssistantMessage: { stopReason: "end_turn" },
        async prompt() {}, async abort() {}, async dispose() {},
      },
    };
  };
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild });
    const result = await runner.run({
      childId: "contract-task", promptDigest: "a".repeat(64), cwd: root, prompt: "work",
      thinkingLevel: "high",
      model: { provider: "anthropic", modelId: "claude-opus-5" },
      roleFraming: "Your role for this task: reviewer.\nThis role is framing only.",
      skills: [{ path: "/tmp/reviewer.md", digest: "ab".repeat(32), bytes: 24 }],
      fleet: { logicalId: "contract-task", rootId: "contract-task", kind: "task", role: "reviewer" },
      maxAttempts: 1,
    });
    assert.equal(result.requestedThinking, "high", "the result must carry what was asked for");
    assert.equal(result.role, "reviewer");
    assert.equal(launched.spec.thinkingLevel, "high", "explicit effort must not be silently lowered");
    assert.deepEqual(launched.requestedModel, { provider: "anthropic", modelId: "claude-opus-5", thinkingLevel: "high" });
    // Role framing is quoted and non-authoritative; lease rules speak last so they win conflicts.
    const framing = launched.spec.appendSystemPrompt;
    assert.ok(framing.indexOf("You are a subagent") < framing.indexOf("Your role for this task"));
    assert.ok(framing.indexOf("Your role for this task") < framing.indexOf("LEASE RULES"));
    // A role must not become permission: tool authority still comes from the lease alone.
    assert.equal(launched.spec.tools, undefined);
    assert.equal(launched.spec.excludeTools, undefined);
    // Skills are guidance passed through to spawn; they do not become a tool grant.
    assert.equal(launched.spec.skills.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("absolute attempt deadline preserves partial work without cooling or retrying a progressing route", async t => {
  const root = mkdtempSync(join(tmpdir(), "runner-attempt-deadline-"));
  const sessionDir = join(root, "sessions", "timed-task", "sessions");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, "partial-test.jsonl"), JSON.stringify({ type: "text_delta", text: "partial 429 note" }));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const actions = [];
  const resolver = {
    async resolve() {
      actions.push("resolve");
      if (actions.length > 1) return {action:"deny",reason:"inherited model has no current eligible account route"};
      return {action:"allow",resource:{id:"broker-fake/lease-fake"},resolvedModel:MODEL, policy:{
        policyId:"lease",agentDir:root,environment:{},async onChildSessionOpened(){},async onBeforeChildAbandoned(){},
        async onChildSessionClosed(){actions.push("release");return {status:"released"};},
      }};
    },
    async reportProviderUnavailable(){actions.push("cooldown");},
  };
  const spawnChild = async () => ({resolved:MODEL,session:{
    usage:{input:17,output:3},sessionFile:join(root,"partial.jsonl"),
    subscribe(fn){const timer=setInterval(()=>fn({type:"tool_execution_update"}),100);return ()=>clearInterval(timer);},
    async prompt(){return new Promise(()=>{});},async abort(){actions.push("abort");},async dispose(){},
  }});
  const runner = new BrokeredChildRunner({resolver,sessionsRoot:join(root,"sessions"),spawnChild,
    noProgressTimeoutMs:1_000,attemptMaxRunMs:1_200});
  const result = await runner.run({childId:"timed-task",promptDigest:"a".repeat(64),model:MODEL,cwd:root,prompt:"review",maxAttempts:3});
  assert.equal(result.status,"failed");
  assert.match(result.error,/controller attempt deadline exceeded after 1200ms/);
  assert.deepEqual(result.route.map(h=>h.outcome),["controller_failure"]);
  assert.equal(result.sessionFile,join(root,"partial.jsonl"));
  assert.equal(result.text,"partial 429 note");
  assert.equal(result.verification,undefined);
  assert.equal(result.usage.output,3);
  assert.deepEqual(actions,["resolve","abort","release"]);
});

test("no-progress deadline aborts a silent route and reports it failover-eligible", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-no-progress-"));
  let aborted = 0;
  const resolver = {
    async resolve() {
      return {
        action: "allow", resource: { id: "provider/model" }, resolvedModel: MODEL,
        policy: {
          policyId: "lease", agentDir: root, environment: {},
          async onChildSessionOpened() {}, async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
    async reportProviderUnavailable() {},
  };
  const spawnChild = async () => ({
    resolved: MODEL,
    session: {
      usage: { input: 0, output: 0 }, latestAssistantMessage: undefined,
      async prompt() { return new Promise(() => {}); },
      async abort() { aborted += 1; }, async dispose() {},
    },
  });
  try {
    const runner = new BrokeredChildRunner({
      resolver, sessionsRoot: join(root, "sessions"), spawnChild,
      noProgressTimeoutMs: 1_000, attemptMaxRunMs: 2_000,
    });
    const result = await runner.run({ childId: "silent-task", promptDigest: "a".repeat(64), model: MODEL, cwd: root, prompt: "work", maxAttempts: 1 });
    assert.equal(result.status, "failed");
    assert.match(result.error, /no-progress deadline/);
    assert.equal(result.route[0].outcome, "unavailable");
    assert.equal(aborted, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the account that fails on the final attempt is still reported as cooled", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-final-health-"));
  const cooled = [];
  const condemned = [];
  let resolved = 0;
  const resolver = {
    async resolve() {
      const attempt = ++resolved;
      return {
        action: "allow",
        resource: { id: `provider/model-${attempt}` },
        resolvedModel: MODEL,
        policy: {
          policyId: `lease-${attempt}`, agentDir: root, environment: {},
          async onChildSessionOpened() {},
          async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
    async reportProviderRateLimited(resourceId) { cooled.push(resourceId); },
    async reportProviderUnavailable(resourceId, _reason, scope) { condemned.push({ resourceId, scope }); },
  };
  const spawnChild = async () => ({
    resolved: MODEL,
    session: {
      usage: { input: 1, output: 1 },
      latestAssistantMessage: { stopReason: "error", errorMessage: "429 rate limit" },
      async prompt() {}, async dispose() {},
    },
  });
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild, delay: async () => {} });
    const result = await runner.run({
      childId: "exhaust-all", promptDigest: "a".repeat(64), model: MODEL, cwd: root,
      prompt: "work", maxAttempts: 2,
    });
    assert.equal(result.status, "failed");
    assert.deepEqual(cooled, ["provider/model-1", "provider/model-2"], "the terminal attempt's account must not stay healthy");
    assert.deepEqual(condemned, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a task-owned fatal error never blames the provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "runner-fatal-health-"));
  const cooled = [];
  const condemned = [];
  const resolver = {
    async resolve() {
      return {
        action: "allow",
        resource: { id: "provider/model-1" },
        resolvedModel: MODEL,
        policy: {
          policyId: "lease-1", agentDir: root, environment: {},
          async onChildSessionOpened() {},
          async onBeforeChildAbandoned() {},
          async onChildSessionClosed() { return { status: "released" }; },
        },
      };
    },
    async reportProviderRateLimited(resourceId) { cooled.push(resourceId); },
    async reportProviderUnavailable(resourceId) { condemned.push(resourceId); },
  };
  const spawnChild = async () => ({
    resolved: MODEL,
    session: {
      usage: { input: 1, output: 1 },
      latestAssistantMessage: { stopReason: "error", errorMessage: "TypeError: undefined is not a function" },
      async prompt() {}, async dispose() {},
    },
  });
  try {
    const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions"), spawnChild, delay: async () => {} });
    const result = await runner.run({ childId: "fatal-task", promptDigest: "a".repeat(64), model: MODEL, cwd: root, prompt: "work", maxAttempts: 3 });
    assert.equal(result.status, "failed");
    assert.equal(result.route.length, 1, "a fatal task error must not retry other accounts");
    assert.deepEqual(cooled, []);
    assert.deepEqual(condemned, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
