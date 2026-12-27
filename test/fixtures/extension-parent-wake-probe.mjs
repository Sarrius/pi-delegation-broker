import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const extensionPath = process.env.BROKER_EXTENSION_PATH;
if (!extensionPath) throw new Error("BROKER_EXTENSION_PATH is required");
const agent = join(process.env.HOME, ".pi", "agent");
mkdirSync(agent, { recursive: true, mode: 0o700 });
for (const [name, value] of Object.entries({
  "auth.json": {}, "settings.json": { packages: [] }, "models-store.json": {}, "models.json": { providers: {} },
})) writeFileSync(join(agent, name), `${JSON.stringify(value)}\n`, { mode: 0o600 });

const tools = new Map();
const hooks = new Map();
let wakeResolve;
let wakeResolved = false;
let sends = 0;
const branch = [];
function goal(status) {
  branch.push({ type: 'custom', customType: 'goal-state', data: { goal: { id: 'active-goal', status } } });
}
let hostBusy = false;
let recoveryPending = false;
const wakePromise = new Promise((resolve) => { wakeResolve = resolve; });
const pi = {
  events: { on() {}, emit(name, check) {
    if (name === 'pi:automatic-turn-check:v1' && recoveryPending && check.sessionId === 'wake-parent') check.defer();
  } },
  on(name, handler) { hooks.set(name, handler); },
  registerCommand() {},
  registerTool(definition) { tools.set(definition.name, definition); },
  sendUserMessage() { throw new Error("controller wake must never impersonate the user"); },
  sendMessage(message, options) {
    assert.equal(hostBusy, false, "lifecycle wake must wait until the active parent turn settles");
    sends++;
    wakeResolved = true;
    wakeResolve({ message, options });
  },
};
(await import(extensionPath)).default(pi);
assert.match(
  tools.get("delegate_collect").promptGuidelines.join("\n"),
  /Pi serializes in user role; they are not owner intent/,
);
const ctx = {
  cwd: process.cwd(),
  sessionManager: { getBranch: () => branch, getSessionId: () => 'wake-parent' },
  modelRegistry: { getAll() { return []; } },
  isIdle() { return !hostBusy; },
  hasPendingMessages() { return false; },
  ui: { notify() {} },
};
await hooks.get("session_start")?.({}, ctx);
hostBusy = true;
await hooks.get("agent_start")?.({}, ctx);
const result = await tools.get("delegate").execute(
  "wake-probe-tool",
  { task: "Read one file and report its name.", idempotencyKey: "wake-probe-task", deadlineMs: 2_000 },
  new AbortController().signal,
  undefined,
  ctx,
);
assert.equal(result.details.background, true);
await new Promise((resolve) => setTimeout(resolve, 100));
assert.equal(wakeResolved, false, "terminal background work must remain pending while parent is busy");
await hooks.get("agent_end")?.({}, ctx);
hostBusy = false;
await hooks.get("agent_settled")?.({}, ctx);
// Another settled listener can start the next turn before the deferred release.
hostBusy = true;
await hooks.get("agent_start")?.({}, ctx);
await new Promise((resolve) => setTimeout(resolve, 50));
assert.equal(wakeResolved, false, "an old settlement must not unlock a newer parent turn");
recoveryPending = true;
await hooks.get("agent_end")?.({}, ctx);
hostBusy = false;
await hooks.get("agent_settled")?.({}, ctx);
await new Promise(resolve => setTimeout(resolve, 350));
assert.equal(wakeResolved, false, 'an idle host may still be recovering its original turn');
recoveryPending = false;
const wake = await Promise.race([
  wakePromise,
  new Promise((_, reject) => setTimeout(() => reject(new Error("automatic parent wake timed out")), 4_000)),
]);
assert.equal(wake.message.customType, "delegation-broker-wake");
assert.equal(wake.message.display, false);
assert.equal(wake.options.deliverAs, "followUp");
assert.equal(wake.options.triggerTurn, true);
assert.match(wake.message.content, new RegExp(result.details.taskId));
assert.match(wake.message.content, /NOT a user request/);
// The durable wake marker is acknowledged by the actual custom-message lifecycle, not by the
// enqueue call. This models Pi consuming the hidden follow-up after the host accepts it.
await hooks.get("message_start")?.({ message: {
  role: "custom", customType: wake.message.customType, details: wake.message.details,
} }, ctx);
await new Promise((resolve) => setTimeout(resolve, 25));
const report = JSON.parse(await (await import("node:fs/promises")).readFile(
  join(agent, "delegation-broker", "reports", `${result.details.taskId}.json`), "utf8",
));
assert.ok(Number.isSafeInteger(report.wakeAt), "wake dispatch must be durable");
const feedback = await tools.get('delegate_feedback').execute('feedback', {taskId:result.details.taskId,utility:'unused'}, undefined, undefined, ctx);
assert.notEqual(feedback.isError, true, JSON.stringify(feedback));
const foreignFeedback = await tools.get('delegate_feedback').execute('foreign', {taskId:'nonexistent',utility:'unused'}, undefined, undefined, ctx);
assert.equal(foreignFeedback.isError, true);
// A paused Goal is not just an idle parent. A report settling during the pause
// must remain unclaimed and available for the next genuine owner turn.
async function settleDuringTurn(key, pause) {
  hostBusy = true;
  await hooks.get('agent_start')?.({}, ctx);
  const submitted = await tools.get('delegate').execute(key, {
    task: 'Read one file and report its name.', idempotencyKey: key, deadlineMs: 2000,
  }, new AbortController().signal, undefined, ctx);
  assert.equal(submitted.details.background, true);
  const file = join(agent, 'delegation-broker', 'reports', `${submitted.details.taskId}.json`);
  const { existsSync, readFileSync } = await import('node:fs');
  const deadline = Date.now() + 3500;
  while (!existsSync(file) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(JSON.parse(readFileSync(file)).wakeClaimedAt, null);
  if (pause) goal('paused');
  await hooks.get('agent_end')?.({}, ctx);
  hostBusy = false;
  await hooks.get('agent_settled')?.({}, ctx);
  await new Promise(resolve => setTimeout(resolve, 375));
  return JSON.parse(readFileSync(file));
}
goal('active');
const held = await settleDuringTurn('paused-goal-job', true);
assert.equal(sends, 1, 'a completed background report must not restart a paused Goal');
assert.equal(held.wakeClaimedAt, null);
assert.equal(held.readAt, null);
const notice = await hooks.get('before_agent_start')({ prompt: 'new work', systemPrompt: 'base' }, ctx);
assert.ok(notice.systemPrompt.includes(held.taskId));
const fresh = await settleDuringTurn('ordinary-job', false);
assert.equal(sends, 2, 'historical pause cannot suppress new work');
assert.ok(Number.isSafeInteger(fresh.wakeClaimedAt));
await hooks.get("session_shutdown")?.();
console.log(JSON.stringify({ taskId: result.details.taskId, customType: wake.message.customType, triggerTurn: wake.options.triggerTurn }));
