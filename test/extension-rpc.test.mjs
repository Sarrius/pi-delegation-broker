import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXTENSION = join(ROOT, "extensions", "pi-delegation-broker.ts");
const PI = join(ROOT, "node_modules", ".bin", "pi");

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function syntheticAgent(home) {
  const agent = join(home, ".pi", "agent");
  mkdirSync(agent, { recursive: true, mode: 0o700 });
  // Live inventory comes from Pi's registry, not the disk catalog. Use a
  // synthetic authorization and a URL that is ineligible for controller probes.
  writeJson(join(agent, "auth.json"), { "test-provider": { type: "api_key", key: "not-a-real-key" } });
  writeJson(join(agent, "models.json"), { providers: {
    "test-provider": {
      api: "openai-completions", baseUrl: "http://test-provider.invalid/v1",
      models: [{ id: "test-model", name: "Test Model", contextWindow: 32_000, maxTokens: 2_048 }],
    },
  } });
  // Prevent package discovery/install from the real agent settings during the subprocess test.
  writeJson(join(agent, "settings.json"), { defaultProjectTrust: "always", packages: [] });
}

async function rpcCommand(process, id, message) {
  process.stdin.write(`${JSON.stringify({ id, type: "prompt", message })}\n`);
  const notices = [];
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC command timed out: ${message}`)), 15_000);
    const onLine = (line) => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === "extension_ui_request" && event.method === "notify") notices.push(event.message);
      if (event.type === "response" && event.id === id) {
        clearTimeout(timer);
        process.stdout.off("data", onData);
        if (!event.success) reject(new Error(`RPC command failed: ${message}`));
        else resolve(notices.join("\n"));
      }
    };
    let buffered = "";
    const onData = (chunk) => {
      buffered += chunk;
      for (;;) {
        const index = buffered.indexOf("\n");
        if (index < 0) break;
        const line = buffered.slice(0, index).replace(/\r$/, "");
        buffered = buffered.slice(index + 1);
        if (line) onLine(line);
      }
    };
    process.stdout.on("data", onData);
  });
}

test("live extension RPC: models and validated tier commands work without model/provider calls", { skip: !process.env.LIVE_EXTENSION_TEST }, async () => {
  // Keep the controller socket below the macOS Unix domain path limit.
  const home = mkdtempSync("/tmp/broker-rpc-");
  syntheticAgent(home);
  const child = spawn(PI, ["--mode", "rpc", "--no-session", "-ne", "-e", EXTENSION], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: home, PI_OFFLINE: "1",
      PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.setDefaultEncoding("utf8");
  try {
    // Wait for the controller, not the startup fallback reading the disk catalog.
    const until = performance.now() + 10_000;
    let models;
    for (let i = 0; ; i++) {
      models = await rpcCommand(child, "models-" + i, "/delegation-broker models test-provider");
      if (models.startsWith("Live broker inventory:") || performance.now() >= until) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(models, /^Live broker inventory:/);
    assert.match(models, /test-provider\/test-model/);
    const added = await rpcCommand(child, "add", "/delegation-broker tier standard add glm-5.3 zai");
    assert.match(added, /Saved standard preference/);
    const listed = await rpcCommand(child, "list", "/delegation-broker tier standard list");
    assert.match(listed, /glm-5\.3 via zai/);
    const removed = await rpcCommand(child, "remove", "/delegation-broker tier standard remove glm-5.3 zai");
    assert.match(removed, /removed glm-5\.3 via zai/);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(home, { recursive: true, force: true });
  }
});
