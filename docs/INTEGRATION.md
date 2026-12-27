# Pi launcher integration boundary

This package does not install itself into Pi and does not modify Pi configuration.

A compatible launcher must enforce all of the following before a brokered child starts:

1. Call a controller-owned trusted resolver before worktree, shim or subprocess creation.
2. Give the resolver only a prompt digest and resolved request facts, not raw prompt text.
3. Let the resolver reserve a lease, verify the exact provider/model, create an owner-only agent directory and return a policy.
4. Start the child with minimal inherited environment, isolated `PI_CODING_AGENT_DIR`, explicit extensions and model scope.
5. Pass only `PI_BROKER_SOCKET`, lease metadata and `PI_BROKER_CAPABILITY` to the child. Do **not** serialize an authorization policy into the environment: `BrokeredLaunchResolver` must bind the exact `EffectiveChildCapability` under the lease, and the extension must retrieve it through lease-scoped IPC.
6. Invoke parent-only hooks after child-session handoff, before-handoff failure and session-process closure.
7. Bind the selected contract's `promptDigest` to the launch request and include its `doneWhen`; mismatched frames are denied before lease reservation.
8. Poll/observe controller-only pending readiness and launch only the exact task/lease returned by `dispatchPending`; atomically `claimReadyTask` before spawn. A queued contract is not itself authority to spawn, and a child terminal result is never acceptance.
9. Load `extensions/pi-behavioral-enforcement.ts` as the final explicit broker extension after every shim, with discovery disabled (`--no-extensions`) and no later extension capable of mutating tool arguments. For an effect-capable launch, pass `launcherAttestationConfig` to `BrokeredLaunchResolver`: it contains one reviewed SHA-256 for each explicit extension and the final behavioral extension path. The resolver refuses an effect before reservation if it is absent; the source-only seam rehashes every extension immediately before spawn and refuses handoff unless the child startup report includes `broker_declare_action`. It calls central `declareBehavioralAction`/`authorizeBehavioralAction` from Pi's blocking `tool_call` hook and `observeBehavioralResult` only after completed `tool_result`; the controller derives its state digest and writes behavioral events separately from provider telemetry. A parent RPC event after execution is too late to block a mismatched effect. Revalidate action snapshot, lease, fence, budget and extension/launcher attestation after any awaited hook/approval and immediately before dispatch; an extension may tighten/ask but cannot force-allow over the controller. This remains a source-pinned reference seam rather than an accepted upstream launcher API. The resolver permits only the bounded `propose_patch` surface when the final behavioral extension is attested; `apply` and `external_write` remain unavailable to children. A host must treat the local seam as owner-authorized alpha operation, not as a production sandbox. `behavioralEnforcement` is a trusted-caller-only low-level seam: do not expose it through config/env/CLI.
10. Run the full pre-registered acceptance plan in an isolated controller verifier, then capture evidence into an owner-only retained `ControllerEvidenceStore` and validate it. `ControllerAcceptanceVerifier` is the reference for fixed command/test checks: its injected controller `runCheck` maps fixed IDs to read-only work, receives no child-selected command or expected output, runs checks serially, and rejects timeout/error/malformed/failing observations. `ControllerVerificationAuthority` then stores a receipt bound to the exact task/lease/fence; `ControllerQueuedTaskVerifier` is the controller-only close→verify→`finalizeVerifiedTask` workflow. Child-supplied `source: controller` text is not trusted without matching metadata and content. The alpha store has a single-writer precondition. Spot audit uses `captureObservation`/`compareSemantic` and passes recaptures to the validator; raw-byte recapture is not semantic comparison. Normalization is opt-in, and a criterion naming timestamp/PID/order/path conflicts with policy that strips that field.

The [source-repository-only reference patch](https://github.com/Sarrius/pi-delegation-broker/blob/main/patches/pi-subagent-workflow-trusted-launcher-seam.patch) demonstrates such a seam against `pi-subagent-workflow` commit `0c28ce87bc45f4c3d66e0100b58ae13cf345978c`, including pinned extension rehash/order and startup-tool attestation. It is an unaccepted local patch and is not part of the npm tarball. Applying it, accepting it upstream, or replacing it with an equivalent stable API remains a human release decision.

### Account aliases and fresh Pi processes

Parent-side account providers must remain in the controller. Extension-registered aliases are **controller inventory identities**, not necessarily standalone providers a fresh `pi --no-extensions` process can resolve. The launcher therefore has a binding canonicalization rule:

1. The broker keeps the leased alias (for example `anthropic-account-2`) in the resource id, lease, health/cooldown accounting and audit trail.
2. In the legacy compatibility path, `writeScopedChildAuth` reads precisely that alias credential but writes it as its base id (`anthropic`) into the child-only `auth.json`, catalog and endpoint config. This remains model-readable and is not permitted for live validation.
3. In the approved proxy path, no child credential file is written: the controller route resolver binds the alias to its in-memory credential reference and the child launches `--provider broker-proxy` with only a non-secret model id.
4. `resolveChildLaunchModel` in the legacy path launches `--provider anthropic --model claude-opus-5`. Since that agent directory contains exactly one credential, the canonical id cannot accidentally select the parent's base account or any other alias.

Do not pass `*-account-N/model` to a fresh isolated Pi child and do not solve this by loading the parent's provider-management extensions: either choice breaks the scoped-credential boundary. Regression coverage lives in `test/scoped-child-auth.test.mjs` and `test/child-launcher.test.mjs`.

### Proxy-backed OAuth (Cursor)

A controller may have a Cursor provider registered at `http://127.0.0.1:<port>/v1`. A bare `--no-extensions` child cannot run Cursor's OAuth handler. The approved native controller path resolves the exact Cursor model and OAuth credential in the parent, invokes Pi's native provider with retries disabled and forces SSE through the owner-run local Cursor bridge. Approved tool schemas and tool-call/result replay remain inside this credentialless boundary. The older `createApprovedOpenAIProviderRoute` path is retained for explicit text-only compatibility tests. The child receives only `broker-proxy` and never gets `auth.json`. The loopback endpoint is accepted only for this explicitly configured adapter; arbitrary HTTP remains rejected. The legacy `writeScopedChildAuth` path still materializes Cursor as `type: api_key` for compatibility and is not live-validation-ready. Regression coverage: `test/scoped-child-auth.test.mjs`, `test/child-rpc.test.mjs`, `test/openai-chat-completions-transport.test.mjs` and `test/live-cursor-controller-proxy-child.test.mjs`.

Other review tools that launch their own Pi processes must configure their own provider access. The broker does not configure those tools or load account-management extensions into children. A brokered child cannot switch the controller model or independently initiate failover.

### Reloading during development

`/reload` re-runs extension activation, but it does **not** re-import `src/*.mjs`: Node caches ES modules by URL for the lifetime of the process, so a reloaded extension keeps calling the already-loaded broker code. Editing anything under `src/` therefore requires a full Pi restart, not a reload.

This matters because the failure is silent — the extension activates, the broker starts, and stale routing or health logic keeps running as if the fix were live. Do not conclude from a reloaded session that a `src/` change had no effect. Confirm which code is actually running by observing a field only the new code can emit; for example `RegistryReloaded` carries `healthCarried` only after the health-preserving reload landed. An audit event is evidence, an assumption is not.

### Credentialless controller-provider proxy

The extension builds an approved `providerTransport + routePreflight + routeResolver` pair from public Pi APIs. With that pair, `BrokeredLaunchResolver` can be constructed with `controllerProxy: { providerId: "broker-proxy" }` and **without** `provisionChildAuth`. Before reserving a lease, the resolver refreshes the owner-side provider snapshot and asks `routePreflight` to validate each exact candidate's current model registration, native runtime, credential availability and API dialect. Unready candidates are quarantined and excluded without starting a child or spending a physical attempt. It then launches the leased resource's model through `extensions/controller-provider-proxy.ts`; the child gets only `PI_BROKER_SOCKET`, its lease-scoped capability and a non-secret model id. There is no child `auth.json`, upstream endpoint credential, OAuth token or parent agent directory.

The proxy calls child-authorized `providerStream` over the owner-only Unix socket. The native boundary accepts bounded text, canonical inline base64 image blocks (`png`, `jpeg`, `gif`, `webp`), approved JSON-schema tools, assistant tool calls and matching tool results. A child advertises image input only when its contract requires `vision_input`, and the parent-native adapter independently verifies that the exact selected model supports images. Remote image URLs, unknown media, provider options, reasoning replay, unknown fields and unapproved tool names are rejected before dispatch; executable functions and provider credentials never cross the boundary. The older hand-built OpenAI/Anthropic adapters remain text-only and reject image replay before credential resolution. The controller remains responsible for immutable route snapshots, one physical dispatch, provider health classification and all retry/failover decisions. The extension constructs its own native adapter from public Pi registry/auth/runtime methods. An explicitly injected owner transport remains a library/test seam, not a sibling-extension integration. Hosts without the required Pi APIs retain only the documented compatibility path; a missing live transport never becomes fake success.

`test/tool-capable-proxy-child.test.mjs` is a deterministic E2E: a real Pi child runs the native `broker-proxy` provider against `ScriptedFakeProvider`; it asserts a local tool call/result round-trip and no child `auth.json`. The owner-authorized fresh-process Cursor canary additionally exercises a real native child read and isolated patch/test flow. A real provider route still requires the owner-gated process in [the provider route protocol](PROVIDER-PROXY-PROTOCOL.md), never ambient authentication.

## Controller provider route gate

`ControllerCredentialStore` keeps one exact API key or short-lived OAuth access token only in controller memory. `ControllerRouteTable` is an owner-only, credential-free JSON configuration that maps one signed resource to exactly one account/model/endpoint/opaque credential reference. `createApprovedAnthropicProviderRoute` and `createApprovedOpenAIProviderRoute` require a matching `ControllerLiveProviderApproval` with a bounded expiry/request count before they can dispatch. They expose no account rotation, default route, ambient auth, SDK retry or failover. Anthropic subscription OAuth is sent as Bearer auth with the Claude Code identity headers; the Cursor path sends Bearer auth to an owner-run loopback OpenAI-compatible bridge; refresh tokens are never forwarded. A real call still requires a separately authorized/pre-registered live experiment; mocked adversarial tests do not establish a live capability.

`ControllerVerifiedRoutingBoard` may reorder only the broker's current signed candidate IDs. It updates from receipt-bound controller acceptance/rejection after terminal finalization; it cannot add a resource, bypass capability/budget/breaker checks, or treat child/provider self-report as routing evidence.

## Failure semantics

- Before handoff: controller release cleans up the lease/agent directory. If controller IPC fails, the resolver retains an explicitly pending record for later reconciliation.
- After handoff: child provider shutdown/session close releases its lease and moves a claimed queued task to `awaiting_result`; parent cleanup cannot complete it. Only controller `finalizeVerifiedTask` with an independent verifier receipt can make it `completed` or `failed`; absent reconciliation escalates at the registered deadline.
- Capacity unavailable: `submit` queues only when the contract names a recovery owner and future deadline. Release/expiry/cooldown transitions make timed work eligible; the supervisor scheduler moves admitted entries to `ready`, while the controller remains responsible for child launch.
- Wait deadline reached: the task becomes `escalated`; it never remains an ownerless, unbounded `paused_capacity` row.
- Provider transport missing: `BrokerIpcServer` returns `provider_transport_unavailable`; it never falls back to fake success.
- A real provider proxy must classify and reconcile any ambiguous external effect. The fake transport only proves pre-effect cancellation.

## Delegation product contract (2026-09-05)

The controller optimizes accepted useful work. A self-contained subtask alone is not a reason to delegate. The parent weighs briefing, child latency, independent parallel work and verification/integration effort; tiny or tightly coupled tasks stay local.

New model-facing `delegate` and workflow node schemas require `work`: `taskClass` (`lookup`, `summary`, `research`, `diagnosis`, `implementation`, `review`, `general`), `deliverable`, `benefit`, `parentWork`, optional `purpose` (`produce` or `review`), `ownedPaths` (absolute paths), and `maxAttempts` (1..8, default 3). Old persisted jobs and direct programmatic callers without this field remain readable/compatible. A child still needs its complete self-contained task brief; the work plan does not grant tools or change authorization.

The declared result belongs to the child while active. The parent receives a fresh bounded ownership projection before each model request, including within-run post-compaction continuations, and continues only independent work. Parent `write` and `edit` calls to declared production paths are blocked until terminal state. This is a typed-tool guard plus a behavioral contract: arbitrary shell operations and semantic duplication without declared paths are not universally detectable. Independent review is explicit. Parallel workflow producers cannot own overlapping paths; an explicit dependency permits sequential ownership. Workflow default concurrency is two.

Cancellation is a request until terminal state. A parent taking over must first cancel, then inspect `delegate_status` until terminal. Collect a completed result before integration. Submission and job updates use a cross-process SQLite lock; identical active task fingerprints within an owner session reuse the existing job. A later new request after terminal completion can run again. Replaying an existing job does not launch another local controller's execution. Simultaneous processes deliberately resuming the identical session still require the existing recovery caveat; submission idempotency does not prove exactly-once execution across all recovery paths.

### Parent compaction and result delivery

Parent compaction changes parent conversation context, not a delegated child's process, immutable brief, task identity, lease, assignment or deadlines. The controller persists jobs/reports outside the conversation and refreshes parent-session/root bindings at lifecycle boundaries. The `context` hook reconstructs current owner assignments and the pending/current-incarnation report inbox on every model request. Its transient `[delegation-broker:context:v1]` projection is prefixed before genuine owner messages because Pi serializes custom messages as user role; it never becomes the latest owner request, splits a tool pair, stores child prose, or accumulates in session history. Missing stores remain explicit unknown state rather than authority to take over. Historical already-woken and workflow-node reports are not re-announced as new parent inbox work.

A saved `session_compact` entry is not necessarily an idle boundary: standalone manual compaction emits that hook while still busy and may have no later `agent_settled`. Pending unclaimed reports therefore retain one unreferenced 250ms local host-readiness retry; `agent_settled` is an immediate fast path, not the only recovery trigger. Readiness retries do not inspect providers or perform inference, claim a wake while busy, alter leases, cancel children, or reset budgets. Pending owner messages and active/preflight parent runs win over a terminal wake. Collected reports are rechecked before claim; close/session replacement cancels retry state. Once claimed, ambiguous host submission is never automatically replayed or unclaimed. Only actual custom `message_start` acknowledges `wakeAt`; durable unread facts remain the safe fallback after ambiguity.

`test/parent-compaction-native-host.test.mjs` exercises a fresh installed Pi and a real isolated child using a scripted offline native provider: standalone manual success/failure/abort, automatic threshold compaction, queued newer owner intent, overflow recovery inside the original run, and workflow completion. It checks unchanged task/contract/budgets, retained ownership, no child restart/abort, one consumed wake, durable collection, and no persisted context projections. The fixture excludes ambient credentials and removes npm-injected `node_modules/.bin` directories from its isolated PATH, so an older SDK dev-dependency CLI cannot silently shadow the installed host; an absolute `PI_BIN` explicitly selects another target. Parent and child share that target PATH. Native liveness requires the host's `ctx.isIdle()` to cover compaction/preflight/queues; older manual-idle semantics are not equivalent evidence. These deterministic control-plane canaries are not external-provider quality or quota evidence.

`delegate_inventory({provider?, history?, verifyLive?, maxChecks?})` returns qualified ready children in `rows`, with excluded/busy/failed/unchecked routes in separate `diagnostics`. The automatic parent roster is a synchronous cached-only projection and never waits for startup, catalog refresh or provider inference on ordinary Enter. It offers only unexpired verified choices; an empty cache is not proof of unavailability. A visible user `message_start` schedules deferred, single-flight background catalog/qualification preparation, rate-limited to one pass per 30 seconds with a 180-second deadline and shutdown cancellation. It does not block input and does not poll inference while idle. Explicit inventory/plan and the real launch still perform their own required on-demand/fresh checks. An isolated synthetic read/tool/result/report canary is mandatory before first owner work; a short text ping alone never creates readiness. Stable route/API/auth/effort conformance lasts ten minutes; availability evidence lasts sixty seconds and is rechecked for every real admission. Checks spend configured provider quota/credits but do not send the owner brief. `verifyLive:false` is a no-spend cached view, never a launch bypass. The selector's ordered allowed-resource list reaches atomic lease admission; fallback is confined to that vetted, qualified list. Reserved controller concurrency is reported. Subscription quota headroom for the ordinary parent is not measurable and is never advertised as guaranteed protection from provider limits. See [resource availability](RESOURCE-AVAILABILITY.md) for cancellation, isolated diagnostic state and shared-controller catalog semantics.

`delegate_plan` shows selection **before qualification**: `eligibleCount` counts policy-compatible routes, not ready children. `rankingBasis` is a benchmark, local ordering, policy, published rates or fallback. `comparison` distinguishes a measured model/effort pair from model-only data, ties, unmatched models, no fresh catalog or no comparable benchmark. Match the protocol ID to `delegate_model_evidence` for the source and conditions. A different actual lease is reported separately from the ranked preference.

`routing-history.sqlite` is a shared controller-only WAL ledger. It survives process replacement, serializes concurrent writes and rejects conflicting event-id reuse. Events contain route identifiers, outcome labels and consumption, not prompts, credentials or raw provider errors. Old per-controller affinity snapshots are imported idempotently as non-comparable legacy aggregates; they cannot train new cohorts because they lack task/effort provenance. Old snapshots remain on disk.

Verified learning cohorts use canonical provider/model identity (account aliases pool model evidence), required capabilities, explicit task class, requested effort and contract version `routing-v4`. Ranking also requires the actual effort to match. Earlier versions remain visible in history but do not silently train this cohort. Update the cohort version when changing the interpretation of acceptance/effort, rather than silently combining incompatible evidence. Ranking uses recent observations (30 days, bounded recent-event query), a Beta(1,1) accepted-rate estimate and neutral 0.5 for fewer than three observations. Quality is primary in 0.05 bands; consumption breaks ties. Sample count no longer multiplies quality. Missing token observations remain unknown. The performance view includes sample counts and Wilson 95% intervals; neither small samples nor different task classes establish a universal model leaderboard.

Only authenticated controller task checks and controller scratch-tree patch checks feed quality. Transport/quota errors go to route history, not model-quality rejection counts. Independent acceptance checks are required before low-risk `lookup`/`summary` work can explore an eligible under-observed model: at most one in ten qualifying selection decisions, serialized across controllers. Repeated selection for the same task and inventory previews do not buy extra exploration. Ineligible/cooling models are never restored by learning. Other task classes do not autonomously explore merely to balance traffic; absence of evidence remains unknown.

`delegate_feedback({taskId, utility, parentIntegrationMs?})` records one final parent-attributed integration outcome: `used`, `reworked`, `redundant`, `unused`. It cannot impersonate an independent quality verdict or train verified scores. `delegate_inventory({history:true})` shows current-session route/usefulness history and shared verified cohort statistics. `/delegation-broker history` gives the human the shared performance and recent route view, also when the runtime is stopped.

Money is explicitly unavailable unless a future authoritative cost adapter supplies it. Tokens, retries and observed time are separate measurements, not fabricated subscription prices. A completed child execution is not automatically verified, and verified work is not automatically useful. Long-term savings require repeated field observations of accepted owner results, including parent integration effort; deterministic lifecycle tests do not establish that economic claim.


### Planning shadow (off by default)

PI_BROKER_SHADOW=1 observes interactive/RPC input, not authorship. No prompt
edits. On pi:work-boundary:v1 ({key,sequence,queued}), send pi:work-plan:v1
({key,at,index,facts}): plan/0, then branch/1, ... for independent work
(32 max). Or emit a public text block: [pi-plan:v1] then a space and the
same JSON without key (4096 chars max). Corrections invalidate keys and stale
blocks. No user text in facts:

    {"work":"counterexample","verification":"replay","scope":"readOnly","context":"shareable","intent":"stable","prior":"none","independent":true,"parentWork":true,"disjoint":true,"branches":1,"resources":"ready","cost":{"solo":1000,"tool":null,"split":40,"brief":90,"coordination":40,"verify":60,"integrate":100,"wait":50,"rework":250}}

Or facts/citations. Bound all branches together: lower solo, equivalent tool
(null if none), upper overhead including risk, one unit. Unknown → solo.
PI_ADAPTIVE_POOLS=1 caps estimated capacity. Status and pi:work-advice:v1
only: no launch, retry, credentials or verification credit. Replay witnesses.

### Passive work discovery (experimental, off by default)

PI_BROKER_DISCOVERY: observe emits local pi:discovery:v1 without paths, text
or accounts; suggest may add a transient hint. guided also asks the parent
to compare local work, splits and blind review, using only final tool statuses
for overlap/error reminders. No profile needed for that question; no source
scan or savings claim without calibration. A directory + ls alone may prompt
local review, not a split. Hints cost input, never trigger probes.

PI_BROKER_BACKGROUND_READINESS=off disables input preparation, not startup,
inventory or launch checks. guided requires explicit on for preparation,
even without a valid profile. Unset flags and restart to undo.

Cached roster per request except forced prompts and unread notices. After a
headless cut, restore only an unchanged initial loadout on a full record match
(allow cleared old usage). No saved edits. Fallback IDs/statuses only; collect
reports as data, not instructions.

PI_BROKER_WORK_PROFILE in a private launcher only. One flat public folder
under canonical cwd; no links or secrets. One model per provider:

    {"root":"/example/project/papers","readOnly":true,"routes":["slot/model"],"cost":{"soloPerKiB":100,"split":20,"brief":120,"coordination":80,"verify":300,"integrate":200,"wait":100,"rework":250,"transferPerKiB":12,"signal":150,"qualification":130,"localPerKiB":"none"}}

One unit. Solo per full KiB; transfer/tool per started KiB (none only if no
equivalent). Brief adds packet and prompt/tools/history replay (workflow:
list, collect, verify; abstain above 1 MiB). Signal once. Bound each branch
including output, retries, failures and qualification on ALL routes cold and
warm without sharing; account for serial execution. Bytes aren't quota.

“Find literal RETRY in papers/road.md.” “Compare facts with citations from
papers/east.md and papers/west.md.” Narrow rules miss cases. Require exact ls
call, result and disk manifest. Unknown history even before a cut, effects or
pending reports veto splits. Recheck visible tools, masks, files and capacity
after callbacks; scripts alone don't qualify. Later hooks may affect delivery.

Splits require PI_ADAPTIVE_POOLS=1 and fresh pi:matching-pools:v2 for every
possible route, even cold. No authority, reservation or guaranteed gain.
Parent checks intent, policy, data, independence, evidence and full cost;
keep first source (sorted for lists) and synthesis. Prefer local tools.

### Independent extensions

Agent Pi is the common host contract. Broker source imports no sibling extension and reads no sibling's private state. It discovers providers from Pi's registry/auth configuration and manages its own observed health and leases. The optional public matching signal is an aggregate ceiling, not private catalog or account-health access. Consequently a provider's quota may remain unknown until the broker observes a request/probe; unknown capacity must remain visible as unknown.

The standalone fresh-Pi regression loads only a scripted Pi provider and this broker, injects no controller pair, and completes a real isolated child through the broker-owned native adapter. The separate combined-package smoke checks coexistence only. Multi-account's legacy only-active preference no longer removes registered models from the shared Pi registry, so all independent Pi clients see the same catalog.
