import assert from "node:assert/strict";
import test from "node:test";
import * as nativeAI from "@earendil-works/pi-ai";
import { AttemptSettlement, outcomeProperties } from "../src/provider-protocol.mjs";
import {
	CONTROLLER_PROVIDER_ADAPTER_ID,
	createControllerProvider,
	isLoopbackRoute,
	requiresSseTransport,
} from "../src/pi-native-provider.ts";

/**
 * Incident `workflow-mtopmw94-8`: `anthropic-account-2/claude-sonnet-5` died as
 * `transport_before_headers` with zero tokens in ~2s. Its published route is the local slot proxy
 * `http://127.0.0.1:41977/anthropic-account-2`, a plain HTTP shim; Pi's default transport attempts
 * a WebSocket upgrade first and the controller dispatches with `maxRetries: 0`, so the usual
 * WS→SSE fallback never ran. Only Cursor was previously forced onto SSE.
 */
test("every loopback slot-proxy route is dispatched over SSE, not just Cursor", () => {
	assert.equal(requiresSseTransport("cursor", "https://api.cursor.sh/v1"), true);
	assert.equal(requiresSseTransport("cursor-account-2", undefined), true);

	assert.equal(requiresSseTransport("anthropic-account-2", "http://127.0.0.1:41977/anthropic-account-2"), true);
	assert.equal(requiresSseTransport("openai-codex-account-5", "http://localhost:51985/openai-codex-account-5"), true);
	assert.equal(requiresSseTransport("anthropic", "http://[::1]:41977/anthropic"), true);

	// A real upstream keeps Pi's negotiated default transport.
	assert.equal(requiresSseTransport("anthropic", "https://api.anthropic.com"), false);
	assert.equal(requiresSseTransport("openai-codex", "https://chatgpt.com/backend-api"), false);
	assert.equal(requiresSseTransport("kimi-coding", undefined), false);

	assert.equal(isLoopbackRoute("not a url"), false);
	assert.equal(isLoopbackRoute("ws://127.0.0.1:41977/x"), false);
	assert.equal(isLoopbackRoute(undefined), false);
});

const SECRET = "oauth-access-secret-that-must-stay-in-the-parent";
function assertReady(value: any, message?: string) {
 assert.equal(value.status,"ready",message);
 assert.match(value.routeFingerprint,/^[a-f0-9]{64}$/);
 assert.doesNotMatch(JSON.stringify(value),new RegExp(SECRET));
}

function makeRegistry(models: any[], options: { events?: any[]; response?: false | { status: number; headers?: Record<string, string> } } = {}) {
	const calls: any[] = [];
	const events = options.events ?? [
		{ type: "start", partial: {} },
		{ type: "text_start", contentIndex: 0, partial: {} },
		{ type: "text_delta", contentIndex: 0, delta: "hello", partial: {} },
		{ type: "text_end", contentIndex: 0, content: "hello", partial: {} },
		{
			type: "done",
			reason: "stop",
			message: {
				content: [{ type: "text", text: "hello" }],
				usage: { input: 4, output: 2, cacheRead: 1, cacheWrite: 0 },
			},
		},
	];
	const registry: any = {
		getAll: () => models,
		find: (provider: string, modelId: string) =>
			models.find((model) => model.provider === provider && model.id === modelId),
		getProvider: (_provider: string) => ({
			baseUrl: "https://provider.example/v1",
			streamSimple: (model: any, context: any, request: any) => {
				const payload = { model: model.id, messages: [{ role: "user", content: "hello" }], stream: true };
				const preparedPayload = request.onPayload?.(payload, model) ?? payload;
				// These fixtures assert effective legacy messages/tools; retain the exact
				// native transcript too. Chronological deltas have dedicated regression tests.
				const observation = context.messages.some((m: any) => m.role === "system") ? {
					systemPrompt: nativeAI.getCurrentSystemPrompt(context.messages),
					messages: context.messages.filter((m: any) => m.role !== "system"),
					tools: nativeAI.getCurrentTools(context.messages),
				} : context;
				calls.push({ model, context: observation, nativeContext: context, request, payload: preparedPayload });
				if (options.response !== false) {
					request.onResponse?.(options.response ?? { status: 200, headers: { "request-id": "req-1" } });
				}
				return (async function* () {
					for (const event of events) {
						if (event.type === "fixture_throw") throw event.error;
						yield event;
					}
				})();
			},
		}),
		getApiKeyAndHeaders: async (_model: any) => ({
			ok: true,
			apiKey: SECRET,
			headers: { "x-parent-only": "yes" },
			env: { PARENT_ONLY: "yes" },
			baseUrl: "https://provider.example/v1",
		}),
	};
	return { registry, calls };
}

function model(provider: string, id: string, api: string, input: Array<"text" | "image"> = ["text"]) {
	return {
		provider,
		id,
		api,
		baseUrl: "https://provider.example/v1",
		contextWindow: 272_000,
		maxTokens: 32_000,
		input,
	};
}

function lease(leaseId: string, provider: string, modelId: string) {
	return {
		leaseId,
		resourceId: `${provider}/${modelId}`,
		capacityGroup: `G-${provider}`,
		profile: "caps/code_reasoning/v1",
	};
}

function snapshot(route: any, sourceLease: any) {
	return {
		taskId: `task-${sourceLease.leaseId}`,
		leaseId: sourceLease.leaseId,
		fencingToken: 1,
		registryFingerprint: route.registryFingerprint,
		registryVersion: route.registryVersion,
		resourceId: sourceLease.resourceId,
		capacityGroup: sourceLease.capacityGroup,
		profile: sourceLease.profile,
		accountAlias: route.accountAlias,
		provider: route.provider,
		model: route.model,
		reasoningEffort: route.reasoningEffort,
		apiDialect: route.apiDialect,
		endpointId: route.endpointId,
		adapterId: route.adapterId,
		credentialRefFingerprint: route.credentialRefFingerprint,
		cacheRetention: route.cacheRetention,
		maxInputBytes: 100_000,
		maxOutputBytes: 100_000,
		maxOutputTokens: 1_000,
		deadlineAt: Date.now() + 10_000,
	};
}

test("controller pre-delegation inference probe verifies an exact native route without exposing response or credentials", async () => {
  const { registry, calls } = makeRegistry([model("cursor", "composer-2.5", "openai-completions")]);
  const pair = createControllerProvider({ modelRegistry: registry });
  const result = await pair.inferenceProbe({ resourceId: "cursor/composer-2.5" });
  assert.equal(result.status, "verified");
  assert.equal(result.checkedAt > 0, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.maxRetries, 0);
  assert.equal(calls[0].request.transport, "sse");
  assert.equal(calls[0].request.maxTokens, 32);
  assert.equal(calls[0].context.tools.length, 0);
  assert.match(calls[0].context.messages[0].content[0].text, /OK/);
  assert.doesNotMatch(JSON.stringify(result), /hello|oauth-access-secret|parent-only/);
});

test("pre-delegation inference probe reports 429 and cancellation as not verified", async () => {
  const { registry, calls } = makeRegistry([model("openai-codex-account-8", "gpt-6-sol", "openai-codex-responses")], {
    response: { status: 429, headers: { "retry-after": "3" } },
    events: [{ type: "error", error: new Error("rate limit from provider; private body") }],
  });
  const pair = createControllerProvider({ modelRegistry: registry });
  const denied = await pair.inferenceProbe({ resourceId: "openai-codex-account-8/gpt-6-sol" });
  assert.equal(denied.status, "failed");
  assert.equal(denied.reason, "rate_limited");
  assert.equal(denied.retryAfterMs, 3_000);
  assert.equal(denied.scope, "capacity_group");
  assert.doesNotMatch(JSON.stringify(denied), /private body/);
  const signal = AbortSignal.abort();
  const cancelled = await pair.inferenceProbe({ resourceId: "openai-codex-account-8/gpt-6-sol", signal });
  assert.equal(cancelled.status, "unknown");
  assert.equal(calls.length, 1, "a cancelled probe never dispatches another provider request");
});

test("native pre-delegation transport failure before headers is not treated as a working route", async () => {
  const { registry } = makeRegistry([model("cursor", "composer-2.5", "openai-completions")], {
    response: false, events: [{ type: "error", error: new Error("private connection refusal") }],
  });
  const result = await createControllerProvider({ modelRegistry: registry }).inferenceProbe({resourceId:"cursor/composer-2.5"});
  assert.equal(result.status,"failed");
  assert.equal(result.reason,"transport_before_headers");
  assert.doesNotMatch(JSON.stringify(result),/private connection refusal/);
});

test("pre-delegation check cannot hang on Pi credential resolution before dispatch", async () => {
  const { registry } = makeRegistry([model("cursor", "composer-2.5", "openai-completions")]);
  registry.getApiKeyAndHeaders = async () => new Promise(() => {});
  const pair = createControllerProvider({ modelRegistry: registry });
  const result = await Promise.race([
    pair.inferenceProbe({ resourceId: "cursor/composer-2.5", timeoutMs: 1_000 }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("preflight stranded caller")), 1_700)),
  ]);
  assert.equal(result.status, "unknown");
  assert.equal(result.reason, "probe_timeout");
});

test("a hung native inference probe returns unknown within its hard deadline even if the SDK ignores abort", async () => {
  const { registry } = makeRegistry([model("cursor", "composer-2.5", "openai-completions")]);
  registry.getProvider = () => ({ streamSimple: () => ({
    [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}), return: async () => ({ done: true }) }; },
  }) });
  const pair = createControllerProvider({ modelRegistry: registry });
  const start = Date.now();
  const result = await Promise.race([
    pair.inferenceProbe({ resourceId: "cursor/composer-2.5", timeoutMs: 1_000 }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("probe stranded caller")), 1_700)),
  ]);
  assert.equal(result.status, "unknown");
  assert.equal(result.reason, "probe_timeout");
  assert.ok(Date.now() - start < 1_650);
});

test("routeResolver covers the current native provider pool without returning credentials", async () => {
	const models = [
		model("openai", "gpt-6-astra", "openai-responses", ["text", "image"]),
		model("cursor", "cursor-grok-4.6", "openai-completions"),
		model("openai-codex-account-2", "gpt-5.6-luna", "openai-codex-responses"),
		model("kimi-coding", "k3", "anthropic-messages"),
		model("anthropic", "claude-opus-4-8", "anthropic-messages"),
		model("zai", "glm-5.3", "openai-completions"),
		model("minimax", "MiniMax-M3", "openai-completions"),
	];
	const { registry } = makeRegistry(models);
	const pair = createControllerProvider({ modelRegistry: registry });
	const routes = [];
	for (const [index, current] of models.entries()) {
		const currentLease = lease(`lease-${index + 1}`, current.provider, current.id);
		const route = await pair.routeResolver(currentLease);
		routes.push(route);
		assert.equal(route.provider, current.provider);
		assert.equal(route.model, current.id);
		assert.equal(route.apiDialect, current.api);
		assert.equal(route.adapterId, CONTROLLER_PROVIDER_ADAPTER_ID);
		assert.match(String(route.credentialRefFingerprint), /^[a-f0-9]{64}$/);
		assert.doesNotMatch(JSON.stringify(route), new RegExp(SECRET));
	}
	assert.equal(new Set(routes.map((route) => route.endpointId)).size, models.length);
	assert.equal(new Set(routes.map((route) => route.registryFingerprint)).size, 1);
	await assert.rejects(
		pair.routeResolver(lease("lease-invalid-effort", models[0].provider, models[0].id), { reasoningEffort: "turbo" }),
		/controller reasoning effort is invalid/,
	);
});

test("Cursor models that explicitly lack effort support cannot silently accept low reasoning", async () => {
	const cursor = { ...model("cursor", "composer-2.5", "openai-completions"), reasoning: true,
		compat: { supportsReasoningEffort: false } };
	const supported = { ...model("cursor-account-2", "composer-2.5-low", "openai-completions"), reasoning: true,
		compat: { supportsReasoningEffort: true, reasoningEffortMap: { low: "low" } } };
	const codex = { ...model("openai-codex-account-8", "gpt-6-sol", "openai-codex-responses"), reasoning: true,
		compat: { supportsReasoningEffort: false }, thinkingLevelMap: { low: "low" } };
	const unknown = { ...model("cursor-account-3", "composer-2.5", "openai-completions"), reasoning: true };
	const alternateFormat = { ...model("cursor-account-4", "alt-thinking", "openai-completions"), reasoning: true,
		compat: { supportsReasoningEffort: false, thinkingFormat: "string-thinking" } };
	const { registry } = makeRegistry([cursor, supported, codex, unknown, alternateFormat]);
	const pair = createControllerProvider({ modelRegistry: registry });
	assert.deepEqual(await pair.routePreflight({ resourceId: "cursor/composer-2.5", requestedThinking: "low" }),
		{ status: "unavailable", reason: "reasoning_effort_unsupported", scope: "resource" });
	assert.deepEqual(await pair.routePreflight({ resourceId: "cursor-account-3/composer-2.5", requestedThinking: "low" }),
		{ status: "unavailable", reason: "reasoning_effort_unsupported", scope: "resource" }, "missing effort metadata is not positive evidence of support");
	assertReady(await pair.routePreflight({ resourceId: "cursor/composer-2.5", requestedThinking: "off" }));
	assertReady(await pair.routePreflight({ resourceId: "cursor-account-3/composer-2.5", requestedThinking: "off" }));
	assertReady(await pair.routePreflight({ resourceId: "cursor-account-2/composer-2.5-low", requestedThinking: "low" }));
	assertReady(await pair.routePreflight({ resourceId: "cursor-account-4/alt-thinking", requestedThinking: "low" }));
	assertReady(await pair.routePreflight({ resourceId: "openai-codex-account-8/gpt-6-sol", requestedThinking: "low" }));
	await assert.rejects(pair.routeResolver(lease("lease-cursor-low", cursor.provider, cursor.id), { reasoningEffort: "low" }),
		/controller reasoning effort is unsupported by the selected model/);
	await assert.rejects(pair.routeResolver(lease("lease-cursor-unknown-low", unknown.provider, unknown.id), { reasoningEffort: "low" }),
		/controller reasoning effort is unsupported by the selected model/);
	assert.equal((await pair.routeResolver(lease("lease-cursor-off", cursor.provider, cursor.id), { reasoningEffort: "off" })).reasoningEffort, "off");
	assert.equal((await pair.routeResolver(lease("lease-cursor-unknown-off", unknown.provider, unknown.id), { reasoningEffort: "off" })).reasoningEffort, "off");
	assert.equal((await pair.routeResolver(lease("lease-supported-low", supported.provider, supported.id), { reasoningEffort: "low" })).reasoningEffort, "low");
	assert.equal((await pair.routeResolver(lease("lease-alternate-low", alternateFormat.provider, alternateFormat.id), { reasoningEffort: "low" })).reasoningEffort, "low");
	assert.equal((await pair.routeResolver(lease("lease-codex-low", codex.provider, codex.id), { reasoningEffort: "low" })).reasoningEffort, "low");
});

test('an explicit native null is unavailable before and after leasing, even if Pi could clamp it', async () => {
 const m={...model('deepseek','deepseek-v4-pro','openai-completions'),reasoning:true,
  thinkingLevelMap:{minimal:null,low:null,medium:null,high:'high',max:'max'}};
 const {registry}=makeRegistry([m]);const pair=createControllerProvider({modelRegistry:registry});
 const id=m.provider+'/'+m.id;
 for(const effort of ['medium','low','xhigh']){
  assert.equal((await pair.routePreflight({resourceId:id,requestedThinking:effort})).reason,'reasoning_effort_unsupported');
  await assert.rejects(pair.routeResolver(lease('bad-'+effort,m.provider,m.id),{reasoningEffort:effort}),/unsupported/);
 }
 assertReady(await pair.routePreflight({resourceId:id,requestedThinking:'high'}));
 m.thinkingLevelMap.high=null as any;
 await assert.rejects(pair.routeResolver(lease('changed',m.provider,m.id),{reasoningEffort:'high'}),/unsupported/);
});

test("active low effort needs positively attested Codex Responses support even after the lease", async () => {
	const supported = { ...model("openai-codex-account-2", "gpt-6-sol", "openai-codex-responses"),
		reasoning: true, thinkingLevelMap: { low: "low" } };
	const remapped = { ...model("openai-codex-account-3", "gpt-6-remapped", "openai-codex-responses"),
		reasoning: true, thinkingLevelMap: { low: "medium" } };
	const unknown = { ...model("openai-codex-account-4", "gpt-6-unknown", "openai-codex-responses"),
		reasoning: true };
	const cursor = { ...model("cursor", "composer-2.5", "openai-completions"),
		reasoning: true, compat: { supportsReasoningEffort: true } };
	const wrongDialect = { ...model("openai-codex-account-5", "gpt-6-other", "openai-completions"),
		reasoning: true, compat: { supportsReasoningEffort: false }, thinkingLevelMap: { low: "low" } };
	const { registry } = makeRegistry([supported, remapped, unknown, cursor, wrongDialect]);
	const pair = createControllerProvider({ modelRegistry: registry });
	assertReady(await pair.routePreflight({resourceId:"openai-codex-account-2/gpt-6-sol",requestedThinking:"low",requireExactEffortSupport:true}));
	for (const resourceId of ["openai-codex-account-3/gpt-6-remapped", "openai-codex-account-4/gpt-6-unknown", "openai-codex-account-5/gpt-6-other", "cursor/composer-2.5"]) {
		assert.deepEqual(await pair.routePreflight({resourceId,requestedThinking:"low",requireExactEffortSupport:true}),
			{status:"unavailable",reason:"reasoning_effort_unsupported",scope:"resource"});
	}
	assertReady(await pair.routePreflight({resourceId:"openai-codex-account-4/gpt-6-unknown",requestedThinking:"off"}));
	assert.deepEqual(await pair.routePreflight({resourceId:"openai-codex-account-4/gpt-6-unknown",requestedThinking:"low"}),
		{status:"unavailable",reason:"reasoning_effort_unsupported",scope:"resource"},
		"even an explicit low request needs a route that can transmit its requested level");
	await assert.rejects(pair.routeResolver(lease("codex-unknown",unknown.provider,unknown.id),{reasoningEffort:"low"}),
		/controller reasoning effort is unsupported/);
	assert.equal((await pair.routeResolver(lease("codex-unknown-off",unknown.provider,unknown.id),{reasoningEffort:"off"})).reasoningEffort,"off");
	await assert.rejects(pair.routeResolver(lease("codex-remapped",remapped.provider,remapped.id),{reasoningEffort:"low"}),
		/controller reasoning effort is unsupported/);
	await assert.rejects(pair.routeResolver(lease("codex-dialect-drift",wrongDialect.provider,wrongDialect.id),{reasoningEffort:"low"}),
		/controller reasoning effort is unsupported/);
	assert.equal((await pair.routeResolver(lease("codex-supported",supported.provider,supported.id),{reasoningEffort:"low"})).reasoningEffort,"low");
});

test("routePreflight rejects stale or unresolvable routes without exposing credentials", async () => {
	const currentModel = model("zai", "glm-5.3", "openai-completions");
	const { registry } = makeRegistry([currentModel]);
	const pair = createControllerProvider({ modelRegistry: registry });
	assert.deepEqual(await pair.routePreflight({ resourceId: "zai/removed-model" }), {
		status: "unavailable", reason: "model_not_registered", scope: "resource",
	});
	assertReady(await pair.routePreflight({ resourceId: currentModel.provider + "/" + currentModel.id }));
	registry.getApiKeyAndHeaders = async () => ({ ok: false });
	const unavailablePair = createControllerProvider({ modelRegistry: registry });
	const unavailable = await unavailablePair.routePreflight({ resourceId: currentModel.provider + "/" + currentModel.id });
	assert.deepEqual(unavailable, { status: "unavailable", reason: "credential_unavailable", scope: "resource" });
	assert.doesNotMatch(JSON.stringify(unavailable), new RegExp(SECRET));
});

/**
 * Incident `workflow-mtoplh4l-7`: the Cursor bridge on `127.0.0.1:49524` had exited, but
 * `models.json` still advertised 211 models behind it, so `delegate_inventory` reported
 * `cursor/composer-2.5` as available frontier capacity and the workflow leased a corpse. A route
 * whose local bridge refuses connections must fail preflight before any lease is issued.
 */
test("routePreflight refuses a loopback route whose local bridge is no longer listening", async (t) => {
	const { createServer } = await import("node:net");
	const live = createServer();
	await new Promise<void>((resolve) => live.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => live.close(() => resolve())));
	const livePort = (live.address() as { port: number }).port;

	// A port that accepted a connection and then closed is exactly the dead-bridge case.
	const dead = createServer();
	await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
	const deadPort = (dead.address() as { port: number }).port;
	await new Promise<void>((resolve) => dead.close(() => resolve()));

	const reachable = model("cursor", "composer-2.5", "openai-completions");
	reachable.baseUrl = `http://127.0.0.1:${livePort}/v1`;
	const unreachable = model("cursor-account-2", "composer-2.5", "openai-completions");
	unreachable.baseUrl = `http://127.0.0.1:${deadPort}/v1`;

	const { registry } = makeRegistry([reachable, unreachable]);
	// Slot-proxy routes resolve their credential against the published local endpoint, and the
	// transport honours `auth.baseUrl` first, so preflight must judge that same effective URL.
	registry.getApiKeyAndHeaders = async (target: any) => ({ ok: true, apiKey: SECRET, baseUrl: target.baseUrl });
	const pair = createControllerProvider({ modelRegistry: registry });

	assertReady(
		await pair.routePreflight({ resourceId: "cursor/composer-2.5" }),
		"a bridge that is still listening stays leasable",
	);
	assert.deepEqual(
		await pair.routePreflight({ resourceId: "cursor-account-2/composer-2.5" }),
		{ status: "unavailable", reason: "route_endpoint_unreachable", scope: "capacity_group" },
		"a dead bridge condemns the whole account, since every sibling model shares the port",
	);
});

test("a real upstream route is never probed for local reachability", async () => {
	const upstream = model("anthropic", "claude-fable-5-1", "anthropic-messages");
	upstream.baseUrl = "https://api.anthropic.com";
	const { registry } = makeRegistry([upstream]);
	const pair = createControllerProvider({ modelRegistry: registry });
	assertReady(await pair.routePreflight({ resourceId: "anthropic/claude-fable-5-1" }));
});

test("native transport maps Pi events and consumes one exact lease binding", async () => {
	const currentModel = model("openai-codex-account-2", "gpt-5.6-luna", "openai-codex-responses");
	const { registry, calls } = makeRegistry([currentModel]);
	const cleaned: Array<{ sessionId: string; provider: string }> = [];
	const pair = createControllerProvider({
		modelRegistry: registry,
		preparePayload: (payload, _model, currentSnapshot) => ({ ...(payload as any), controller_task: currentSnapshot.taskId }),
		cleanupSession: (sessionId, provider) => cleaned.push({ sessionId, provider }),
	});
	const currentLease = lease("lease-stream", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease, { reasoningEffort: "high" });
	const sent: string[] = [];
	const output = [];
	for await (const event of pair.providerTransport.stream(
		snapshot(route, currentLease),
		{ systemPrompt: "system", messages: [{ role: "user", content: "say hello" }] },
		{ onSendStarted: () => sent.push("started") },
	)) {
		output.push(event);
	}

	assert.deepEqual(sent, ["started"]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].request.apiKey, SECRET);
	assert.equal(calls[0].request.maxRetries, 0);
	assert.equal(calls[0].request.maxTokens, 1_000);
	assert.equal(calls[0].request.reasoning, "high");
	assert.equal(calls[0].request.sessionId, "task-lease-stream");
	assert.equal(calls[0].payload.controller_task, "task-lease-stream");
	assert.deepEqual(cleaned, [{ sessionId: "task-lease-stream", provider: currentModel.provider }]);
	assert.deepEqual(calls[0].context, {
		systemPrompt: "system",
		messages: [{ role: "user", content: "say hello" }],
		tools: [],
	});
	assert.deepEqual(output, [
		{ type: "headers", payload: { httpStatus: 200, providerRequestId: "req-1" } },
		{ type: "block_start", payload: { index: 0, blockType: "text" } },
		{ type: "text_delta", payload: { index: 0, delta: "hello" } },
		{ type: "block_end", payload: { index: 0, value: "hello" } },
		{ type: "usage", payload: { input: 4, output: 2, cacheRead: 1, cacheWrite: 0 } },
		{ type: "terminal", outcome: "succeeded_terminal", payload: { httpStatus: 200, providerRequestId: "req-1", finishReason: "stop" } },
	]);
	await assert.rejects(
		(async () => {
			for await (const _event of pair.providerTransport.stream(snapshot(route, currentLease), {
				messages: [{ role: "user", content: "again" }],
			})) { /* binding must be single-use */ }
		})(),
		/controller provider route binding is unavailable/,
	);
});

test("Codex Astra native transport preserves image-bearing user and tool-result replay", async () => {
	const currentModel = model("openai-codex-account-2", "gpt-6-astra", "openai-codex-responses", ["text", "image"]);
	const { registry, calls } = makeRegistry([currentModel]);
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-vision", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease);
	const image = { type: "image", data: "iVBORw==", mimeType: "image/png" };
	const output = [];
	for await (const event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [
			{ role: "user", content: [{ type: "text", text: "inspect" }, image] },
			{ role: "assistant", content: [{ type: "toolCall", id: "call_image", name: "read", arguments: { path: "logo.png" } }] },
			{ role: "toolResult", toolCallId: "call_image", toolName: "read", content: [{ type: "text", text: "Image Size: 64x64." }, image], isError: false },
		],
		tools: [{ name: "read", description: "read", inputSchema: {} }],
	})) output.push(event);
	const terminal = output.at(-1);
	assert.equal(terminal?.type, "terminal");
	if (terminal?.type === "terminal") assert.equal(terminal.outcome, "succeeded_terminal");
	assert.equal(calls[0].model.id, "gpt-6-astra");
	assert.equal(calls[0].model.api, "openai-codex-responses");
	assert.deepEqual(calls[0].model.input, ["text", "image"]);
	assert.deepEqual(calls[0].context.messages[0].content, [{ type: "text", text: "inspect" }, image]);
	assert.deepEqual(calls[0].context.messages[2].content, [{ type: "text", text: "Image Size: 64x64." }, image]);
});

test("direct OpenAI Astra keeps the native Responses dialect and image/tool replay", async () => {
	const currentModel = {
		...model("openai", "gpt-6-astra", "openai-responses", ["text", "image"]),
		contextWindow: 272_000,
		maxTokens: 128_000,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	};
	const { registry, calls } = makeRegistry([currentModel]);
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-openai-astra", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease, { reasoningEffort: "max" });
	const image = { type: "image", data: "iVBORw==", mimeType: "image/png" };
	for await (const _event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [
			{ role: "user", content: [{ type: "text", text: "inspect" }, image] },
			{ role: "assistant", content: [{ type: "toolCall", id: "call_openai_astra", name: "read", arguments: { path: "logo.png" } }] },
			{ role: "toolResult", toolCallId: "call_openai_astra", toolName: "read", content: [{ type: "text", text: "Image Size: 64x64." }, image], isError: false },
		],
		tools: [{ name: "read", description: "read", inputSchema: {} }],
	})) { /* consume */ }
	assert.equal(route.apiDialect, "openai-responses");
	assert.equal(calls[0].request.reasoning, "max");
	assert.equal(calls[0].model.contextWindow, 272_000);
	assert.equal(calls[0].model.maxTokens, 128_000);
	assert.deepEqual(calls[0].context.messages[0].content, [{ type: "text", text: "inspect" }, image]);
	assert.deepEqual(calls[0].context.messages[2].content, [{ type: "text", text: "Image Size: 64x64." }, image]);
});

test("native Fable uses Anthropic Messages with 1M limits and image/tool replay", async () => {
	const currentModel = {
		...model("anthropic-account-2", "claude-fable-5-1", "anthropic-messages", ["text", "image"]),
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
	};
	const { registry, calls } = makeRegistry([currentModel]);
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-fable", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease, { reasoningEffort: "xhigh" });
	const image = { type: "image", data: "iVBORw==", mimeType: "image/png" };
	for await (const _event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [
			{ role: "user", content: [{ type: "text", text: "inspect" }, image] },
			{ role: "assistant", content: [{ type: "toolCall", id: "call_fable", name: "read", arguments: { path: "logo.png" } }] },
			{ role: "toolResult", toolCallId: "call_fable", toolName: "read", content: [{ type: "text", text: "Image Size: 64x64." }, image], isError: false },
		],
		tools: [{ name: "read", description: "read", inputSchema: {} }],
	})) { /* consume */ }
	assert.equal(route.apiDialect, "anthropic-messages");
	assert.equal(calls[0].request.reasoning, "xhigh");
	assert.equal(calls[0].model.contextWindow, 1_000_000);
	assert.equal(calls[0].model.maxTokens, 128_000);
	assert.deepEqual(calls[0].context.messages[0].content, [{ type: "text", text: "inspect" }, image]);
	assert.deepEqual(calls[0].context.messages[2].content, [{ type: "text", text: "Image Size: 64x64." }, image]);
});

test("text-only native route rejects image replay before provider dispatch", async () => {
	const currentModel = model("cursor", "text-only", "openai-completions", ["text"]);
	const { registry, calls } = makeRegistry([currentModel]);
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-text-only-image", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease);
	const output = [];
	for await (const event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [{ role: "user", content: [{ type: "image", data: "iVBORw==", mimeType: "image/png" }] }],
	})) output.push(event);
	assert.equal(calls.length, 0);
	assert.deepEqual(output, [{ type: "terminal", outcome: "rejected_before_send", payload: { providerReason: "invalid_request" } }]);
});

test("native Anthropic HTTP rejection is visible even when Pi skips the error response hook", async () => {
	const current = model("anthropic-account-2", "claude-sonnet-5", "anthropic-messages");
	const { registry } = makeRegistry([current]);
	const originalFetch = globalThis.fetch;
	let requests = 0;
	globalThis.fetch = async () => {
		requests++;
		return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
	};
	try {
		registry.getProvider = () => ({
			async *streamSimple(_model: any, _context: any, options: any) {
				// Pi 1.5/1.6: the SDK throws before onResponse, even for an HTTP error.
				await (options.fetch ?? globalThis.fetch)("https://provider.example/v1/messages?beta=true", { method: "POST" });
				yield { type: "error", reason: "error", error: new Error("request refused") };
			},
		});
		const pair = createControllerProvider({ modelRegistry: registry });
		const active = lease("lease-http-429", current.provider, current.id);
		const route = await pair.routeResolver(active);
		const output = [];
		for await (const event of pair.providerTransport.stream(snapshot(route, active), {
			messages: [{ role: "user", content: "answer" }],
		})) output.push(event);
		assert.equal(output[0].type, "headers");
		assert.equal(output[0].payload.httpStatus, 429);
		assert.equal(output[1].outcome, "rate_limited");
		assert.equal(output[1].payload.retryAfterMs, 60_000);
		assert.deepEqual(await pair.inferenceProbe({ resourceId: active.resourceId }),
			{ status: "failed", reason: "rate_limited", scope: "capacity_group", retryAfterMs: 60_000 });
		assert.equal(requests, 2);
	} finally { globalThis.fetch = originalFetch; }
});

test("a provider-looking error before observed headers stays transport-owned", async () => {
	const currentModel = model("anthropic-account-2", "claude-opus-5", "anthropic-messages");
	const { registry } = makeRegistry([currentModel], {
		response: false,
		events: [{ type: "error", reason: "error", error: new Error("401 invalid x-api-key") }],
	});
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-preheader-error", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease);
	const output = [];
	for await (const event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [{ role: "user", content: "answer" }],
	})) output.push(event);
	assert.deepEqual(output, [
		{ type: "terminal", outcome: "transport_before_headers", payload: {} },
	]);
});

test("native transport consumes provider reasoning without widening the text-only controller stream", async () => {
	const currentModel = model("anthropic", "claude-opus-4-8", "anthropic-messages");
	const { registry } = makeRegistry([currentModel], {
		events: [
			{ type: "start", partial: {} },
			{ type: "thinking_start", contentIndex: 0, partial: {} },
			{ type: "thinking_delta", contentIndex: 0, delta: "private streamed reasoning", partial: {} },
			// OpenAI Responses may replace streamed reasoning with its final summary at item.done.
			{ type: "thinking_end", contentIndex: 0, content: "final reasoning summary", partial: {} },
			{ type: "text_start", contentIndex: 1, partial: {} },
			{ type: "text_delta", contentIndex: 1, delta: "answer", partial: {} },
			{ type: "text_end", contentIndex: 1, content: "answer", partial: {} },
			{ type: "done", reason: "stop", message: { content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "answer" }] } },
		],
	});
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-reasoning", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease, { reasoningEffort: "high" });
	const output = [];
	for await (const event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [{ role: "user", content: "answer" }],
	})) {
		output.push(event);
	}
	assert.deepEqual(output.map((event) => event.type), ["headers", "block_start", "text_delta", "block_end", "terminal"]);
	const finalEvent = output.at(-1);
	assert.equal(finalEvent?.type, "terminal");
	if (finalEvent?.type === "terminal") assert.equal(finalEvent.outcome, "succeeded_terminal");
});

test("Cursor native routes force SSE instead of a second WebSocket dispatch", async () => {
	const currentModel = model("cursor", "cursor-grok-4.6", "openai-completions");
	const { registry, calls } = makeRegistry([currentModel]);
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-cursor", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease);
	for await (const _event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [{ role: "user", content: "say hello" }],
	})) { /* consume the validated stream */ }
	assert.equal(calls[0].request.transport, "sse");
});

test("native transport forwards tool schemas and Codex compound tool-call ids without executable functions", async () => {
	const currentModel = model("openai-codex-account-4", "gpt-5.6-sol", "openai-codex-responses");
	const { registry, calls } = makeRegistry([currentModel], {
		events: [
			{ type: "start", partial: {} },
			{ type: "toolcall_start", contentIndex: 0, partial: {} },
			// Native OpenAI-compatible SDKs emit an id/name-only first chunk.
			{ type: "toolcall_delta", contentIndex: 0, delta: "", partial: {} },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"greeting.txt"}', partial: {} },
			{ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "call_1|fc_1", name: "write", arguments: { path: "greeting.txt" } }, partial: {} },
			{ type: "done", reason: "toolUse", message: { content: [{ type: "toolCall", id: "call_1|fc_1", name: "write", arguments: { path: "greeting.txt" } }], usage: { input: 4, output: 3 } } },
		],
	});
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-tools", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease);
	const output = [];
	for await (const event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [
			{ role: "user", content: "use the tool" },
			{ role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "write", arguments: { path: "old.txt" } }] },
			{ role: "toolResult", toolCallId: "call_0", toolName: "write", content: "written", isError: false },
		],
		tools: [{ name: "write", description: "write", inputSchema: {} }],
	})) {
		output.push(event);
	}
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].context.tools, [{ name: "write", description: "write", parameters: {} }]);
	assert.deepEqual(calls[0].context.messages[1], {
		role: "assistant",
		content: [{ type: "toolCall", id: "call_0", name: "write", arguments: { path: "old.txt" } }],
	});
	assert.deepEqual(calls[0].context.messages[2], {
		role: "toolResult",
		content: [{ type: "text", text: "written" }],
		toolCallId: "call_0",
		toolName: "write",
		isError: false,
	});
	assert.deepEqual(output, [
		{ type: "headers", payload: { httpStatus: 200, providerRequestId: "req-1" } },
		{ type: "block_start", payload: { index: 0, blockType: "tool_call", id: "call_1|fc_1", name: "write" } },
		{ type: "tool_call_delta", payload: { index: 0, delta: '{"path":"greeting.txt"}' } },
		{ type: "block_end", payload: { index: 0, value: '{"path":"greeting.txt"}' } },
		{ type: "usage", payload: { input: 4, output: 3, cacheRead: 0, cacheWrite: 0 } },
		{ type: "terminal", outcome: "succeeded_terminal", payload: { httpStatus: 200, providerRequestId: "req-1", finishReason: "tool_use" } },
	]);
});

test("DeepSeek native parallel read calls preserve wire JSON while comparing argument objects structurally", async () => {
	const m = model("deepseek", "deepseek-v4-pro", "openai-completions");
	const first = { path: "first.txt" };
	const second = { path: "second.txt", offset: 1, limit: 2 };
	const wire = '{ "limit": 2, "offset": 1, "path": "second.txt" }';
	async function run(raw: string, args: unknown, extra: Record<string, unknown> = {}, maxOutputBytes = 100_000) {
		const events = [{ type: "start" }, ...[first, args].flatMap((value, contentIndex) => [
			{ type: "toolcall_start", contentIndex },
			{ type: "toolcall_delta", contentIndex, delta: "" },
			{ type: "toolcall_delta", contentIndex, delta: contentIndex ? raw : '{ "path" : "first.txt" }' },
			{ type: "toolcall_end", contentIndex, toolCall: { type: "toolCall", id: "call_" + contentIndex,
				name: "read", arguments: value, ...(contentIndex ? extra : {}) } },
		]), { type: "done", reason: "toolUse" }];
		const { registry } = makeRegistry([m], { events });
		const pair = createControllerProvider({ modelRegistry: registry });
		const l = lease("lease-parallel", m.provider, m.id);
		const route = await pair.routeResolver(l);
		const out = [];
		for await (const e of pair.providerTransport.stream({ ...snapshot(route, l), maxOutputBytes }, {
			messages: [{ role: "user", content: "read two files" }],
			tools: [{ name: "read", description: "read", inputSchema: {} }],
		})) out.push(e);
		return out;
	}
	const ok = await run(wire, second);
	assert.equal(ok.at(-1)?.outcome, "succeeded_terminal");
	assert.deepEqual(ok.filter(e => e.type === "block_end").map(e => e.payload.value), ['{ "path" : "first.txt" }', wire]);
	for (const [raw, args, extra, reason] of [
		[wire, { ...second, offset: "1" }, {}, "tool_arguments_mismatch"],
		['{"a":[1,2]}', { a: [2, 1] }, {}, "tool_arguments_mismatch"],
		['{"a":1', { a: 1 }, {}, "tool_arguments_invalid"],
		[wire, second, { argumentsError: SECRET }, "tool_arguments_invalid"],
		[wire, second, { extra: SECRET }, "tool_call_invalid"],
		[wire, second, { id: "call_0" }, "tool_id_duplicate"],
		[wire, second, { id: "bad id!" }, "tool_id_invalid"],
		[wire, second, { name: "write" }, "tool_not_advertised"],
		[wire, second, { name: "ls" }, "tool_not_advertised_ls"],
		[wire, second, { name: "test" }, "tool_not_advertised_test"],
		[wire, second, { name: "mcp_pi_read" }, "tool_not_advertised_prefixed"],
		[wire, second, { name: SECRET }, "tool_not_advertised"],
		[wire, second, { name: "bad name" }, "tool_name_invalid"],
	] as const) {
		const out = await run(raw, args, extra);
		assert.equal(out.at(-1)?.outcome, "malformed_provider_frame");
		assert.equal(out.at(-1)?.payload.providerReason, reason);
		assert.equal(out.filter(e => e.type === "block_start").length, 1);
		assert.doesNotMatch(JSON.stringify(out), new RegExp(SECRET));
	}
	// An SDK that sends only the finished arguments must still obey the aggregate byte bound.
	assert.equal((await run("", second, {}, 50)).at(-1)?.payload.providerReason, "tool_output_limit");
});

test("Cursor Grok forwards its LF-joined compound tool-call id", async () => {
	const currentModel = model("cursor", "cursor-grok-4.6", "openai-completions");
	const toolCallId = "call-12345678-1234-1234-1234-123456789abc-1\nfc_12345678-1234-1234-1234-123456789abc_0";
	const { registry } = makeRegistry([currentModel], {
		events: [
			{ type: "start", partial: {} },
			{ type: "toolcall_start", contentIndex: 0, partial: {} },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"README.md"}', partial: {} },
			{ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: toolCallId, name: "read", arguments: { path: "README.md" } }, partial: {} },
			{ type: "done", reason: "toolUse", message: { content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: "README.md" } }], usage: { input: 8, output: 4 } } },
		],
	});
	const pair = createControllerProvider({ modelRegistry: registry });
	const currentLease = lease("lease-cursor-grok-tool", currentModel.provider, currentModel.id);
	const route = await pair.routeResolver(currentLease);
	const output = [];
	for await (const event of pair.providerTransport.stream(snapshot(route, currentLease), {
		messages: [{ role: "user", content: "read README.md" }],
		tools: [{ name: "read", description: "read", inputSchema: {} }],
	})) output.push(event);
	assert.deepEqual(output.slice(1, 4), [
		{ type: "block_start", payload: { index: 0, blockType: "tool_call", id: toolCallId, name: "read" } },
		{ type: "tool_call_delta", payload: { index: 0, delta: '{"path":"README.md"}' } },
		{ type: "block_end", payload: { index: 0, value: '{"path":"README.md"}' } },
	]);
	const finalEvent = output.at(-1);
	assert.equal(finalEvent?.type, "terminal");
	if (finalEvent?.type === "terminal") assert.equal(finalEvent.outcome, "succeeded_terminal");
});

test("native dispatch preserves Retry-After and missing-model cause, not only readiness probes", async () => {
 for (const [status, message, expected, delay] of [[429,"rate limited","rate_limited",3000],[404,"model not found","model_unavailable",undefined]] as const) {
  const currentModel=model("deepseek","deepseek-v4-pro","openai-completions");
  const {registry}=makeRegistry([currentModel],{response:{status,headers:status===429?{"retry-after":"3"}:{}},events:[{type:"error",error:new Error(message)}]});
  const pair=createControllerProvider({modelRegistry:registry});const currentLease=lease("lease-errors",currentModel.provider,currentModel.id);
  const route=await pair.routeResolver(currentLease);const out=[];
  for await(const e of pair.providerTransport.stream(snapshot(route,currentLease),{messages:[{role:"user",content:"x"}]}))out.push(e);
  assert.equal(out.at(-1)?.payload.providerReason,expected);assert.equal(out.at(-1)?.payload.retryAfterMs,delay);
 }
});

test("orphan empty tool deltas remain malformed and route fingerprints track credential changes", async () => {
 const currentModel=model("deepseek","deepseek-v4-pro","openai-completions");
 const {registry}=makeRegistry([currentModel],{events:[{type:"toolcall_delta",contentIndex:0,delta:""}]});
 let secret="one";registry.getApiKeyAndHeaders=async()=>({ok:true,apiKey:secret});
 const pair=createControllerProvider({modelRegistry:registry});const id="deepseek/deepseek-v4-pro";
 const first=await pair.routePreflight({resourceId:id});secret="two";const second=await pair.routePreflight({resourceId:id});
 assert.notEqual(first.routeFingerprint,second.routeFingerprint);
 const currentLease=lease("lease-orphan",currentModel.provider,currentModel.id);const route=await pair.routeResolver(currentLease);const out=[];
 for await(const e of pair.providerTransport.stream(snapshot(route,currentLease),{messages:[{role:"user",content:"x"}]}))out.push(e);
 assert.equal(out.at(-1)?.outcome,"malformed_provider_frame");
});

test("Codex readiness uses positively attested low on cold metadata and warm inference, without changing high work", async () => {
 const currentModel={...model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses'),reasoning:true,thinkingLevelMap:{low:'low',high:'high'}};
 const {registry,calls}=makeRegistry([currentModel]);const pair=createControllerProvider({modelRegistry:registry});const id=currentModel.provider+'/'+currentModel.id;
 const preflight=await pair.routePreflight({resourceId:id,requestedThinking:'off'});assertReady(preflight);assert.equal(preflight.minimumReadinessThinking,'low');
 assert.equal((await pair.inferenceProbe({resourceId:id})).status,'verified');assert.equal(calls[0].request.reasoning,'low');
 const currentLease=lease('lease-high-not-lowered',currentModel.provider,currentModel.id);const route=await pair.routeResolver(currentLease,{reasoningEffort:'high'});
 for await(const _event of pair.providerTransport.stream(snapshot(route,currentLease),{messages:[{role:'user',content:'hello'}]})){}
 assert.equal(calls[1].request.reasoning,'high');assert.equal(route.reasoningEffort,'high');
});
test("warm Codex readiness explicitly requests attested low rather than the SDK1.1 none default", async () => {
 const currentModel={...model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses'),reasoning:true,thinkingLevelMap:{low:'low'}};
 const {registry,calls}=makeRegistry([currentModel]);const pair=createControllerProvider({modelRegistry:registry});
 assert.equal((await pair.inferenceProbe({resourceId:currentModel.provider+'/'+currentModel.id})).status,'verified');assert.equal(calls[0].request.reasoning,'low');
});
test("unattested or non-Codex routes never acquire an invented readiness minimum", async () => {
 for(const currentModel of [model('openai-codex-account-6','unknown','openai-codex-responses'),{...model('anthropic','other','anthropic-messages'),reasoning:true,thinkingLevelMap:{low:'low'}},{...model('openai-codex-account-6','wrong-api','openai-completions'),reasoning:true,thinkingLevelMap:{low:'low'}},{...model('openai-codex-account-6','no-reasoning','openai-codex-responses'),reasoning:false,thinkingLevelMap:{low:'low'}},{...model('openai-codex-account-6','no-low-map','openai-codex-responses'),reasoning:true,thinkingLevelMap:{high:'high'}}]){
  const {registry,calls}=makeRegistry([currentModel]);const pair=createControllerProvider({modelRegistry:registry});const id=currentModel.provider+'/'+currentModel.id;
  assert.equal((await pair.routePreflight({resourceId:id})).minimumReadinessThinking,undefined);
  assert.equal((await pair.inferenceProbe({resourceId:id})).status,'verified');assert.equal(calls[0].request.reasoning,undefined);
 }
});
test("semantic unsupported request fields after HTTP200 are not provider truncation; transport and quota remain distinct", async () => {
 for(const [status,message,expected,responseSeen] of [[200,"Unsupported value: 'none'. (param: reasoning.effort)",'rejected_before_send',true],[200,'Unsupported parameter: temperature','rejected_before_send',true],[200,'connection reset','stream_truncated',true],[503,'Unsupported parameter: temperature','stream_truncated',true],[429,"Unsupported value: 'none'",'rate_limited',true],[200,'Unsupported parameter: temperature','transport_before_headers',false]] as const){
  const currentModel=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');const {registry}=makeRegistry([currentModel],{response:responseSeen?{status}:false,events:[{type:'error',error:new Error(message)}]});
  const pair=createControllerProvider({modelRegistry:registry});const currentLease=lease('lease-semantic',currentModel.provider,currentModel.id);const route=await pair.routeResolver(currentLease);const out=[];
  for await(const event of pair.providerTransport.stream(snapshot(route,currentLease),{messages:[{role:'user',content:'hello'}]}))out.push(event);
  assert.equal(out.at(-1)?.outcome,expected);
  if(expected==='rejected_before_send')assert.equal(out.at(-1)?.payload.providerReason,'invalid_request');
 }
});

test("warm semantic HTTP200 request rejection preserves its invalid-request category", async () => {
 const currentModel=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');
 const {registry}=makeRegistry([currentModel],{events:[{type:'error',error:new Error('Unsupported parameter: temperature')}],response:{status:200}});
 const result=await createControllerProvider({modelRegistry:registry}).inferenceProbe({resourceId:currentModel.provider+'/'+currentModel.id});
 assert.equal(result.status,'failed');assert.equal(result.reason,'model_request_rejected');assert.equal(result.scope,'resource');
});

test("semantic2xx rejection requires a direct unsupported error, not redirects or quoted transport history", async () => {
 const actual=[];const expectedOutcomes=[];
 for(const [status,message,expected] of [[302,'Unsupported parameter: temperature','stream_truncated'],[101,'Unsupported value: none','stream_truncated'],[200,'connection reset; previous error: Unsupported parameter: temperature','stream_truncated'],[200,'Unsupported parameter: temperature; subsequent connection reset','stream_truncated'],[200,JSON.stringify({message:'Unsupported parameter: temperature',error:{code:'ETIMEDOUT'}}),'stream_truncated'],[200,JSON.stringify({detail:'Unsupported parameter: temperature',error:{type:'transport_error'}}),'stream_truncated'],[200,JSON.stringify({error:{message:'Unsupported parameter: temperature',type:'invalid_request_error',code:'unsupported_parameter'}}),'rejected_before_send'],[200,JSON.stringify({detail:"Unsupported value: 'none'. (param: reasoning.effort)"}),'rejected_before_send'],[200,'200: '+JSON.stringify({error:{message:'Unsupported parameter: temperature'}}),'rejected_before_send']] as const){
  const m=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');const {registry}=makeRegistry([m],{response:{status},events:[{type:'error',error:new Error(message)}]});const pair=createControllerProvider({modelRegistry:registry});const l=lease('lease-direct-semantic',m.provider,m.id);const r=await pair.routeResolver(l);const out=[];
  for await(const e of pair.providerTransport.stream(snapshot(r,l),{messages:[{role:'user',content:'hello'}]}))out.push(e);
  actual.push(out.at(-1)?.outcome);expectedOutcomes.push(expected);
 }
 assert.deepEqual(actual,expectedOutcomes);
});
test("partial native text, reasoning or tool output never becomes a safe before-send rejection", async () => {
 const prefixes=[
  [{type:'text_start',contentIndex:0},{type:'text_delta',contentIndex:0,delta:'partial'}],
  [{type:'text_start',contentIndex:0},{type:'text_end',contentIndex:0,content:''}],
  [{type:'thinking_start',contentIndex:0},{type:'thinking_delta',contentIndex:0,delta:'partial'},{type:'thinking_end',contentIndex:0,content:'partial'}],
  [{type:'toolcall_start',contentIndex:0},{type:'toolcall_delta',contentIndex:0,delta:'{'}],
  [{type:'toolcall_start',contentIndex:0},{type:'toolcall_end',contentIndex:0,toolCall:{type:'toolCall',id:'tool-1',name:'read',arguments:{path:'fixture.txt'}}}],
 ];
 const outcomes=[];
 for(const prefix of prefixes){
  const m=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');const {registry}=makeRegistry([m],{response:{status:200},events:[...prefix,{type:'error',error:new Error('Unsupported parameter: temperature')}]});const pair=createControllerProvider({modelRegistry:registry});const l=lease('lease-partial',m.provider,m.id);const r=await pair.routeResolver(l);const out=[];
  for await(const e of pair.providerTransport.stream(snapshot(r,l),{messages:[{role:'user',content:'hello'}],tools:[{name:'read',description:'fixture',inputSchema:{type:'object'}}]}))out.push(e);
  const outcome=out.at(-1)?.outcome;outcomes.push(outcome);
  assert.equal(outcome,'stream_truncated');assert.equal(outcomeProperties(outcome).effectAmbiguous,true);assert.equal(outcomeProperties(outcome).automaticRetryCandidate,false);
  // Fake-only protocol phase exercise, not a signed route/lease acceptance receipt.
  const settlement=new AttemptSettlement({snapshotFingerprint:'f'.repeat(64)});settlement.transition('admitted');settlement.transition('provider_send_started');settlement.transition('headers_seen');if(out.some(e=>e.type==='block_start'))settlement.transition('streaming_tentative');assert.doesNotThrow(()=>settlement.canSettleTerminal(outcome,{observedAt:1}));
 }
 assert.deepEqual(outcomes,prefixes.map(()=> 'stream_truncated'));
});
test("warm unsupported error after partial native output remains inconclusive", async () => {
 const prefixes=[[{type:'text_start',contentIndex:0},{type:'text_delta',contentIndex:0,delta:'partial'}],[{type:'text_start',contentIndex:0},{type:'text_end',contentIndex:0,content:''}],[{type:'thinking_start',contentIndex:0}],[{type:'toolcall_start',contentIndex:0}]];
 for(const prefix of prefixes)for(const type of ['error','fixture_throw']){
  const m=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');const {registry}=makeRegistry([m],{response:{status:200},events:[...prefix,{type,error:new Error('Unsupported parameter: temperature')}]});const result=await createControllerProvider({modelRegistry:registry}).inferenceProbe({resourceId:m.provider+'/'+m.id});assert.equal(result.status,'unknown');assert.equal(result.reason,'inference_incomplete');
 }
});
test("native iterator errors retain the same before-content versus partial-content distinction", async () => {
 const prefixes=[[],[{type:'text_start',contentIndex:0}],[{type:'thinking_start',contentIndex:0}],[{type:'toolcall_start',contentIndex:0}]];
 for(const prefix of prefixes){const m=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');const {registry}=makeRegistry([m],{response:{status:200},events:[...prefix,{type:'fixture_throw',error:new Error('Unsupported parameter: temperature')}]});const pair=createControllerProvider({modelRegistry:registry});const l=lease('lease-iterator',m.provider,m.id);const r=await pair.routeResolver(l);const out=[];for await(const e of pair.providerTransport.stream(snapshot(r,l),{messages:[{role:'user',content:'hello'}]}))out.push(e);assert.equal(out.at(-1)?.outcome,prefix.length?'stream_truncated':'rejected_before_send');}
});
test("done error frames cannot turn final or open content into a definite unsupported request", async () => {
 for(const [prefix,content,expected] of [[[],[],'rejected_before_send'],[[{type:'text_start',contentIndex:0}],[],'stream_truncated'],[[],[{type:'text',text:'partial'}],'stream_truncated']] as const){const m=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');const {registry}=makeRegistry([m],{response:{status:200},events:[...prefix,{type:'done',reason:'error',message:{content,errorMessage:'Unsupported parameter: temperature'}}]});const pair=createControllerProvider({modelRegistry:registry});const l=lease('lease-done-error',m.provider,m.id);const r=await pair.routeResolver(l);const out=[];for await(const e of pair.providerTransport.stream(snapshot(r,l),{messages:[{role:'user',content:'hello'}]}))out.push(e);assert.equal(out.at(-1)?.outcome,expected);}
});
test("unsupported-message parsing observes the explicit8192-character boundary conservatively", async () => {
 const base=JSON.stringify({detail:'Unsupported parameter: temperature',padding:''});
 for(const [length,expected] of [[8192,'rejected_before_send'],[8193,'stream_truncated']] as const){const message=JSON.stringify({detail:'Unsupported parameter: temperature',padding:'x'.repeat(length-base.length)});assert.equal(message.length,length);const m=model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses');const {registry}=makeRegistry([m],{response:{status:200},events:[{type:'error',error:new Error(message)}]});const pair=createControllerProvider({modelRegistry:registry});const l=lease('lease-bounded-message',m.provider,m.id);const r=await pair.routeResolver(l);const out=[];for await(const e of pair.providerTransport.stream(snapshot(r,l),{messages:[{role:'user',content:'hello'}]}))out.push(e);assert.equal(out.at(-1)?.outcome,expected);}
});
test("internal readiness never leaks its low minimum into an explicit off work request", async () => {
 const m={...model('openai-codex-account-6','gpt-6.1-sol','openai-codex-responses'),reasoning:true,thinkingLevelMap:{low:'low'}};const {registry,calls}=makeRegistry([m]);const pair=createControllerProvider({modelRegistry:registry});await pair.inferenceProbe({resourceId:m.provider+'/'+m.id});assert.equal(calls[0].request.reasoning,'low');const l=lease('lease-off-preserved',m.provider,m.id);const r=await pair.routeResolver(l,{reasoningEffort:'off'});for await(const _e of pair.providerTransport.stream(snapshot(r,l),{messages:[{role:'user',content:'hello'}]})){}assert.equal(r.reasoningEffort,'off');assert.equal(calls[1].request.reasoning,undefined);
});

test("routeResolver fails closed when Pi cannot resolve an exact model credential", async () => {
	const currentModel = model("anthropic", "claude-opus-4-8", "anthropic-messages");
	const { registry } = makeRegistry([currentModel]);
	registry.getApiKeyAndHeaders = async () => ({ ok: false, error: "No API key found" });
	const pair = createControllerProvider({ modelRegistry: registry });
	await assert.rejects(
		pair.routeResolver(lease("lease-no-auth", currentModel.provider, currentModel.id)),
		/controller provider credential is unavailable/,
	);
});
