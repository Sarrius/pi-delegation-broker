import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("cold cached inventory and preview never pay for served-model probes; live refresh still checks aliases", { timeout: 15000 }, async t => {
  const home = mkdtempSync("/tmp/pibr-cache-");
  const agent = join(home, ".pi", "agent");
  const overrides = { HOME: home, PI_CODING_AGENT_DIR: agent, PI_BROKER_PUBLIC_CATALOG: "off",
    PI_DELEGATION_BROKER_STATE_DIR: join(agent, "delegation-broker") };
  const previous = Object.fromEntries(Object.keys(overrides).map(k => [k, process.env[k]]));
  Object.assign(process.env, overrides);
  const hooks = new Map(), tools = new Map();
  const model = { provider: "deepseek", id: "deepseek-flash", api: "openai-completions",
    baseUrl: "https://fixture.invalid/v1", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 };
  const ctx = { cwd: home, sessionManager: { getSessionId: () => "probe-owner" }, modelRegistry: { getAll: () => [model] },
    controllerProvider: { routePreflight: async () => ({ status: "unavailable", reason: "fixture_unavailable" }),
      routeResolver: () => assert.fail("no child route"), providerTransport: { stream: () => assert.fail("no child") } } };
  t.after(async () => {
    try { await hooks.get("session_shutdown")?.({}, ctx); }
    finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(home, { force: true, recursive: true });
    }
  });
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "fixture" } }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { deepseek: { baseUrl: model.baseUrl } } }));
  const posts = [];
  let listings = 0, pauseListing;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init?.method === "POST") {
      posts.push(JSON.parse(init.body));
      return Response.json({ model: model.id });
    }
    if (url === `${model.baseUrl}/models`) {
      listings++;
      if (pauseListing) await pauseListing();
    }
    return Response.json({ data: [{ id: model.id }] });
  });
  const { default: extension } = await import("../extensions/pi-delegation-broker.ts");
  extension({ events: { on() {}, emit() {} }, on: (k, f) => hooks.set(k, f),
    registerTool: def => tools.set(def.name, def), registerCommand() {} });
  const run = (name, params) => tools.get(name).execute("preview", params, undefined, undefined, ctx);
  const inventory = await run("delegate_inventory", { verifyLive: false });
  assert.notEqual(inventory.isError, true);
  assert.equal(posts.length, 0, "cold startup must not request inference");
  const plan = { task: "PRIVATE_SAMPLE", tier: "standard", thinking: "off",
    work: { taskClass: "review", deliverable: "Check fixture" } };
  await run("delegate_plan", { ...plan, verifyLive: false });
  assert.equal(posts.length, 0, "no paid call during cached selection");
  // A live request arriving during a free refresh must still run its own alias check.
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  pauseListing = () => { entered.resolve(); return resume.promise; };
  const cached = run("delegate_plan", { ...plan, verifyLive: false });
  await entered.promise;
  const live = run("delegate_plan", { ...plan, verifyLive: true });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(posts.length, 0);
  } finally { resume.resolve(); }
  await Promise.all([cached, live]);
  assert.ok(listings > 0);
  assert.deepEqual(posts, [{ model: model.id, messages: [{ role: "user", content: "." }], max_tokens: 1, stream: false }]);
});
