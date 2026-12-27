import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelAffinityJournal } from "../src/model-affinity-journal.mjs";
import { ControllerVerifiedRoutingBoard } from "../src/verified-routing-board.mjs";
import { RoutingHistoryStore } from "../src/routing-history-store.mjs";

const CAPS = ["code_reasoning", "text_generation"];
test('a checked high-effort result does not train off/low routing for the same task class',t=>{
  const root=mkdtempSync(join(tmpdir(),'effort-history-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const store=new RoutingHistoryStore({path:join(root,'history.sqlite')});t.after(()=>store.close());
  const journal=new ModelAffinityJournal({store});
  for(let i=0;i<3;i++)journal.recordVerified({resourceId:'p/b',context:'test',capabilities:CAPS,
    latencyMs:20,outcome:'accepted',effectiveThinking:'high'});
  const rank=effort=>journal.rank({resourceIds:['p/a','p/b'],capabilities:CAPS,context:'test',efforts:new Map([['p/b',effort]])});
  assert.deepEqual(rank('low'),['p/a','p/b']);
  assert.deepEqual(rank('high'),['p/b','p/a']);
  assert.deepEqual(rank('off'),['p/a','p/b']);
  for(let i=0;i<3;i++)journal.recordVerified({resourceId:'p/b',context:'test',capabilities:CAPS,
    latencyMs:20,outcome:'accepted'});
  assert.deepEqual(rank('off'),['p/a','p/b'],'unknown effective effort is not off');
});

function journal() {
  const root = mkdtempSync(join(tmpdir(), "affinity-"));
  return { root, path: join(root, "journal.json"), journal: new ModelAffinityJournal({ path: join(root, "journal.json"), now: () => 1000 }) };
}

test("affinity requires sufficient verified evidence before it can reorder a route", () => {
  const setup = journal();
  try {
    const a = "zai/glm-5.3";
    const b = "ollama/kimi-k3";
    setup.journal.recordVerified({ resourceId: a, capabilities: CAPS, outcome: "accepted", latencyMs: 100 });
    setup.journal.recordVerified({ resourceId: a, capabilities: CAPS, outcome: "accepted", latencyMs: 100 });
    assert.deepEqual(setup.journal.rank({ resourceIds: [b, a], capabilities: CAPS }), [b, a], "two observations are not enough to learn");
    setup.journal.recordVerified({ resourceId: a, capabilities: CAPS, outcome: "accepted", latencyMs: 100 });
    assert.deepEqual(setup.journal.rank({ resourceIds: [b, a], capabilities: CAPS }), [a, b]);
    assert.equal(existsSync(setup.path), true);
    const reloaded = new ModelAffinityJournal({ path: setup.path, now: () => 2000 });
    assert.deepEqual(reloaded.rank({ resourceIds: [b, a], capabilities: CAPS }), [a, b], "journal persists controller evidence");
  } finally { rmSync(setup.root, { recursive: true, force: true }); }
});

test("a verified routing bridge writes an affinity only after receipt/outcome validation", () => {
  const setup = journal();
  const records = [];
  const board = { record: (entry) => records.push(entry), score: () => undefined, rank: () => [] };
  const authority = { verify: (verification, binding) => verification?.token === "valid" && binding.taskId === "task-a" };
  try {
    const bridge = new ControllerVerifiedRoutingBoard({ routingBoard: board, verificationAuthority: authority, affinityJournal: setup.journal, now: () => 3000 });
    assert.throws(() => bridge.recordFinalized({ taskId: "task-a", leaseId: "lease-a", fencingToken: 1, verification: { status: "accepted", token: "forged" }, outcome: { status: "completed" }, resourceId: "zai/glm-5.3", capabilities: CAPS, latencyMs: 10 }), /authentic/);
    assert.deepEqual(setup.journal.snapshot().observations, {}, "forged receipt changes nothing");
    bridge.recordFinalized({ taskId: "task-a", leaseId: "lease-a", fencingToken: 1, verification: { status: "accepted", token: "valid" }, outcome: { status: "completed" }, resourceId: "zai/glm-5.3", capabilities: CAPS, latencyMs: 10, tokens: 321, attempts: 2 });
    assert.equal(records.length, CAPS.length, "the existing verified board also receives the observation");
    const entry = Object.values(setup.journal.snapshot().observations)[0];
    assert.equal(entry.tokenTotal, 321, "controller-observed token use reaches the learned efficiency journal");
    assert.equal(entry.attemptTotal, 2, "the journal retains failover effort, not only final success");
  } finally { rmSync(setup.root, { recursive: true, force: true }); }
});
test("receipt-backed quality retains effective effort for reporting without changing requested routing-v3 context", () => {
  const root=mkdtempSync(join(tmpdir(),"affinity-effective-"));
  const store=new RoutingHistoryStore({path:join(root,"history.sqlite")});
  try {
    const affinity=new ModelAffinityJournal({store,now:()=>1000});
    const board={record(){},score(){},rank(){return []}};
    const authority={verify:(receipt,binding)=>receipt?.token==="valid"&&binding.taskId==="task-a"};
    const bridge=new ControllerVerifiedRoutingBoard({routingBoard:board,verificationAuthority:authority,
      affinityJournal:affinity,now:()=>1000});
    const input={taskId:"task-a",leaseId:"lease-a",fencingToken:1,verification:{status:"accepted",token:"valid"},
      outcome:{status:"completed"},resourceId:"zai/glm-5.3",capabilities:CAPS,latencyMs:10,
      context:"routing-v3:review:requested-off",effectiveThinking:"low"};
    assert.throws(()=>bridge.recordFinalized({...input,effectiveThinking:"unknown"}),/effective thinking/);
    assert.equal(store.count("quality"),0);
    bridge.recordFinalized(input);
    const quality=store.list({kind:"quality"});
    assert.equal(quality.length,1);
    assert.equal(quality[0].data.effectiveThinking,"low");
    assert.equal(quality[0].data.context,"routing-v3:review:requested-off");
    assert.equal(affinity.rank({resourceIds:["zai/glm-5.3"],capabilities:CAPS,
      context:"routing-v3:review:requested-off"})[0],"zai/glm-5.3");
  } finally {store.close();rmSync(root,{recursive:true,force:true});}
});
test("between equally reliable routes the more efficient one is preferred", () => {
  const setup = journal();
  try {
    const frugal = "zai/glm-5.3";
    const wasteful = "openrouter/deepseek/deepseek-v4-pro";
    for (let i = 0; i < 4; i++) {
      setup.journal.recordVerified({ resourceId: frugal, capabilities: CAPS, outcome: "accepted", latencyMs: 1_000, tokens: 2_000, attempts: 1 });
      setup.journal.recordVerified({ resourceId: wasteful, capabilities: CAPS, outcome: "accepted", latencyMs: 9_000, tokens: 40_000, attempts: 2 });
    }
    // Identical acceptance records, so only observed consumption can separate them.
    assert.deepEqual(setup.journal.rank({ resourceIds: [wasteful, frugal], capabilities: CAPS }), [frugal, wasteful]);
  } finally { rmSync(setup.root, { recursive: true, force: true }); }
});

test("efficiency never outranks reliability: a frugal route that fails verification loses", () => {
  const setup = journal();
  try {
    const frugalButWrong = "openrouter/google/gemini-3.7-flash";
    const heavyButRight = "anthropic/claude-opus-5";
    for (let i = 0; i < 4; i++) {
      setup.journal.recordVerified({ resourceId: frugalButWrong, capabilities: CAPS, outcome: "rejected", latencyMs: 200, tokens: 500, attempts: 1 });
      setup.journal.recordVerified({ resourceId: heavyButRight, capabilities: CAPS, outcome: "accepted", latencyMs: 8_000, tokens: 60_000, attempts: 1 });
    }
    assert.deepEqual(setup.journal.rank({ resourceIds: [frugalButWrong, heavyButRight], capabilities: CAPS }), [heavyButRight, frugalButWrong]);
  } finally { rmSync(setup.root, { recursive: true, force: true }); }
});

test("a route with no consumption sample is still ranked on reliability alone", () => {
  const setup = journal();
  try {
    const measured = "zai/glm-5.3";
    for (let i = 0; i < 3; i++) {
      setup.journal.recordVerified({ resourceId: measured, capabilities: CAPS, outcome: "accepted", latencyMs: 500 });
    }
    const record = setup.journal.snapshot().observations[`${[...CAPS].sort().join("+")}\u0000${measured}`];
    assert.equal(record.tokenTotal, 0, "an absent usage report must not be invented");
    assert.deepEqual(setup.journal.rank({ resourceIds: ["ollama/kimi-k3", measured], capabilities: CAPS }), [measured, "ollama/kimi-k3"]);
  } finally { rmSync(setup.root, { recursive: true, force: true }); }
});

test("a v1 journal keeps its verified reliability history and loses only the money estimate", () => {
  const root = mkdtempSync(join(tmpdir(), "affinity-v1-"));
  const path = join(root, "journal.json");
  const taskClass = [...CAPS].sort().join("+");
  const proven = "anthropic/claude-opus-5";
  const key = `${taskClass}\u0000${proven}`;
  try {
    writeFileSync(path, JSON.stringify({
      schemaVersion: 1,
      observations: {
        [key]: { taskClass, resourceId: proven, accepted: 6, rejected: 1, latencyTotalMs: 7_000, costTotalMicros: 42_000, lastObservedAt: 900 },
        [`${taskClass}\u0000broken`]: { taskClass, resourceId: "broken", accepted: "many" },
      },
    }));
    const migrated = new ModelAffinityJournal({ path, now: () => 1000 });
    const entry = migrated.snapshot().observations[key];
    assert.equal(migrated.snapshot().schemaVersion, 2);
    assert.deepEqual(entry, {
      taskClass, resourceId: proven, accepted: 6, rejected: 1,
      latencyTotalMs: 7_000, tokenTotal: 0, attemptTotal: 0, lastObservedAt: 900,
    }, "verified accept/reject history survives; the cost estimate does not become evidence");
    assert.equal(Object.hasOwn(migrated.snapshot().observations, `${taskClass}\u0000broken`), false, "a corrupt entry is dropped, not migrated");
    // Migrated evidence must still be usable immediately, and its absent token sample must not
    // be read as a route that consumed nothing.
    assert.deepEqual(migrated.rank({ resourceIds: ["ollama/kimi-k3", proven], capabilities: CAPS }), [proven, "ollama/kimi-k3"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an unknown future schema is not silently reinterpreted as current evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "affinity-v9-"));
  const path = join(root, "journal.json");
  try {
    writeFileSync(path, JSON.stringify({ schemaVersion: 9, observations: { x: { taskClass: "t", resourceId: "a/b", accepted: 9, rejected: 0, latencyTotalMs: 1, lastObservedAt: 1 } } }));
    assert.deepEqual(new ModelAffinityJournal({ path, now: () => 1000 }).snapshot(), { schemaVersion: 2, observations: {} });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
