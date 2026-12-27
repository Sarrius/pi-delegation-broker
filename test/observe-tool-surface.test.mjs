import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { BrokeredChildRunner } from "../src/brokered-runner.mjs";
import { createSelectContract } from "../src/model-selector.mjs";
import { createControllerProvider } from "../src/pi-native-provider.ts";
import { catalogToBrokerRegistry } from "../src/provider-catalog.mjs";
import { SingleHostBrokerSupervisor } from "../src/supervisor.mjs";
import { BrokeredLaunchResolver } from "../src/trusted-launch-resolver.mjs";

const controls = ["broker_checkpoint", "broker_declare_action", "broker_report"];
const digest = data => createHash("sha256").update(data).digest("hex");
const call = (name, path) => ({ name, arguments: { path } });

// Only upstream inference is scripted. Use a real leased Pi RPC child, native adapter,
// behavioral monitor and IPC to exercise prompt, advertisement, execution and replay.
async function run(t, turns, options = {}) {
  const root = mkdtempSync("/tmp/pibr-tools-");
  let supervisor;
  t.after(async () => {
    try { await supervisor?.stop(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const cwd = join(root, "fixture");
  mkdirSync(cwd);
  for (let i = 0; i < 31; i++) writeFileSync(join(cwd, `${i}.txt`), `value-${i}\n`);
  const model = { provider: "deepseek", id: "deepseek-flash", api: "openai-completions",
    baseUrl: "https://fixture.invalid/v1", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192 };
  const registry = catalogToBrokerRegistry([{ provider: model.provider, baseUrl: model.baseUrl, api: model.api,
    models: [model] }], { confidence: "observed" });
  const requests = [];
  const native = createControllerProvider({ modelRegistry: {
    getAll: () => [model], find: (p, id) => p === model.provider && id === model.id ? model : undefined,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture-only" }),
    getProvider: () => ({ async *streamSimple(_model, context, opts) {
      const n = requests.length;
      const { messages } = context;
      const tools = (context.tools ?? getCurrentTools(messages)).map(tool => tool.name).sort();
      requests.push({ tools, messages });
      opts.onResponse?.({ status: 200, headers: {} });
      yield { type: "start" };
      const content = (turns[n] ?? []).map((tool, i) => ({ type: "toolCall", id: `t${n}_${i}`, ...tool }));
      for (const [contentIndex, toolCall] of content.entries()) {
        yield { type: "toolcall_start", contentIndex };
        yield { type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments) };
        yield { type: "toolcall_end", contentIndex, toolCall };
      }
      if (!content.length) {
        content.push({ type: "text", text: "DONE" });
        yield { type: "text_start", contentIndex: 0 };
        yield { type: "text_delta", contentIndex: 0, delta: "DONE" };
        yield { type: "text_end", contentIndex: 0, content: "DONE" };
      }
      yield { type: "done", reason: turns[n] ? "toolUse" : "stop", message: { content, usage: { input: 30, output: 12 } } };
    } }),
  } });
  const controllerToken = "observe-tools-controller-fixture-123456789";
  supervisor = new SingleHostBrokerSupervisor({ stateDir: join(root, "state"), registry,
    allowUnsignedFixture: true, controllerToken, behavioralEnforcement: "blocking_monitor",
    routeResolver: native.routeResolver, providerTransport: native.providerTransport });
  await supervisor.start();
  const extensionPaths = ["child-shim", "controller-provider-proxy", "pi-behavioral-enforcement"]
    .map(name => new URL(`../extensions/${name}.ts`, import.meta.url).pathname);
  const resolver = new BrokeredLaunchResolver({ socketPath: supervisor.socketPath, controllerToken,
    agentRoot: join(root, "agents"), controllerProxy: { providerId: "broker-proxy" }, extensionPaths,
    launcherAttestationConfig: { behavioralExtensionPath: extensionPaths.at(-1),
      trustedExtensionDigests: extensionPaths.map(path => digest(readFileSync(path))) },
    selectContract: createSelectContract({ registry, availability: () => supervisor.inventory(), currency: () => ({}) }),
    resolveModelForResource: () => ({ provider: model.provider, modelId: model.id }),
  });
  const runner = new BrokeredChildRunner({ resolver, sessionsRoot: join(root, "sessions") });
  const prompt = "Inspect the fixture and reply DONE.";
  let result;
  try {
    result = await runner.run({ childId: "observe-tools", prompt, promptDigest: digest(prompt), cwd,
      thinkingLevel: "off", maxAttempts: 1, capabilityRequest: { operationClass: "observe", taskDescription: prompt,
        requiredCapabilities: ["text_generation"], budget: { maxAttempts: 1 } }, ...options });
  } finally { await runner.dispose(); }
  assert.equal(supervisor.auditSnapshot().leases.length, 0);
  return { result, requests };
}

function verifySurface(requests, names) {
  for (const { messages, tools } of requests) {
    assert.deepEqual(tools, [...controls, ...names].sort());
    const system = messages.find(m => m.role === "system");
    const prompt = [system.content, ...Object.values(system.sections ?? {})].join("\n");
    assert.equal(prompt.match(/allowed_tools: ([^\n]+)/)?.[1], names.join(", ") || "none");
  }
}

test("default child can ls, find and grep after 28 read turns including 18 filesystem errors and a final parallel pair", { timeout: 60000 }, async t => {
  // Reproduce the observed shape, not a claim about the unknown historical tool name.
  const turns = Array.from({ length: 28 }, (_, i) => {
    const batch = [call("read", `${i}.txt`)];
    if (i >= 7) batch.push(call("read", i < 24 ? `missing-${i}` : i === 24 ? "." : `${i + 3}.txt`));
    return batch;
  });
  turns.push([call("ls", ".")],
    [{ name: "find", arguments: { pattern: "30.txt", path: "." } }],
    [{ name: "grep", arguments: { pattern: "value-30", path: "30.txt" } }]);
  const { result, requests } = await run(t, turns);
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.text.trim(), "DONE");
  assert.equal(requests.length, 32);
  verifySurface(requests, ["read", "grep", "ls", "find"]);
  const results = requests.at(-1).messages.filter(m => m.role === "toolResult");
  assert.equal(results.length, 52);
  assert.equal(results.filter(r => r.toolName === "read" && r.isError).length, 18);
  assert.deepEqual(results.slice(-5, -2).map(m => [m.toolName, m.isError]), [["read", false], ["read", false], ["ls", false]]);
  assert.match(JSON.stringify(results.at(-3).content), /30\.txt/);
  for (const [index, name, expected] of [[-2, "find", /30\.txt/], [-1, "grep", /value-30/]]) {
    const result = results.at(index);
    assert.equal(result.toolName, name);
    // The Pi CLI does not bundle rg or fd. In a minimal CI image an offline
    // tool error must still reach the next turn rather than abort the stream.
    if (result.isError) {
      assert.match(JSON.stringify(result.content), /not available and could not be downloaded/);
      t.diagnostic(`${name}: verified missing-binary error replay only`);
    } else assert.match(JSON.stringify(result.content), expected);
  }
});

test("requesting no file tools leaves only the control tools without falling back to Pi defaults", async t => {
  const { result, requests } = await run(t, [], { tools: [] });
  assert.equal(result.status, "completed", result.error);
  assert.equal(requests.length, 1);
  verifySurface(requests, []);
});

test("a restricted read-only child rejects an excluded parallel tool without retry or acceptance", async t => {
  const { result, requests } = await run(t, [[call("read", "0.txt")], [call("read", "1.txt"), call("ls", ".")]],
    { tools: ["read", "ls", "bash"], excludeTools: ["ls"] });
  assert.equal(requests.length, 2);
  verifySurface(requests, ["read"]);
  assert.equal(result.status, "failed");
  assert.match(result.error, /malformed_provider_frame.*tool_not_advertised_ls/);
  assert.equal(result.verification, undefined);
  const messages = readFileSync(result.sessionFile, "utf8").trim().split("\n").map(line => JSON.parse(line).message);
  assert.deepEqual(messages.filter(m => m?.role === "toolResult").map(m => m.toolCallId), ["t0_0"],
    "neither call from the malformed second turn should execute");
});
