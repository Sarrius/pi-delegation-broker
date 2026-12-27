import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createAppServer } from "../server.mjs";

async function demo(t) {
  const server = createAppServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("demo serves labelled UI and temporary broker state", async (t) => {
  const base = await demo(t);
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /DEMO · temporary SQLite · no real agents/);
  const state = await fetch(`${base}/api/state`);
  assert.equal(state.status, 200);
  assert.equal(typeof await state.json(), "object");
  const reset = await fetch(`${base}/api/reset`, { method: "POST" });
  assert.equal(reset.status, 200);
});

test("demo rejects cross-origin writes, malformed JSON and oversized bodies", async (t) => {
  const base = await demo(t);
  assert.equal((await fetch(`${base}/api/reset`, {
    method: "POST", headers: { origin: "https://untrusted.example" },
  })).status, 403);
  assert.equal((await fetch(`${base}/api/simulate`, {
    method: "POST", body: "{",
  })).status, 400);
  assert.equal((await fetch(`${base}/api/simulate`, {
    method: "POST", body: JSON.stringify({ taskDescription: "x".repeat(70_000) }),
  })).status, 413);
});

test("closing one demo does not close another demo's database", async (t) => {
  const first = createAppServer();
  first.listen(0, "127.0.0.1");
  await once(first, "listening");
  const second = await demo(t);
  const closed = once(first, "close");
  first.close();
  await closed;
  assert.equal((await fetch(`${second}/api/state`)).status, 200);
});
