/** Controller-only selection. Compare every sufficient route before pinning
 * a profile and effort. Reselect on a fresh snapshot after exclusions. */

import { createHash } from 'node:crypto';
import { preferenceMatches, taskModelTier } from "./model-preferences.mjs";
import { effectiveThinkingLevel } from './model-thinking-policy.mjs';
import { THINKING_LEVELS } from './child-contract.mjs';
import { orderByTask } from "./model-criteria.mjs";
import { meetsQualityFloor, qualityForModel } from "./model-quality-catalog.mjs";
import { apexAdmissionAllows, apexAdmissionKind } from "./apex-admission.mjs";
import { baseRouteProvider, evaluateRouteEligibility, modelPolicyGeneration } from "./model-provenance-policy.mjs";

const CONFIDENCE_RANK = Object.freeze({ measured: 0, observed: 1, assumed: 2 });
const OPERATION_CLASSES = Object.freeze(new Set(["observe", "propose_patch", "apply", "external_write"]));
const ADMISSION_CLASSES = Object.freeze(new Set(["control", "verify", "work"]));
const EFFECT_CAPABLE = Object.freeze(new Set(["propose_patch", "apply", "external_write"]));
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
// Denial text is surfaced through the launch resolver, which refuses anything outside this
// alphabet. Keeping the reasons inside it means a denial explains itself instead of collapsing
// into a generic "broker policy denied launch".
const SAFE_REASON = /^[A-Za-z0-9 _.-]{1,120}$/;

const DEFAULT_LATENCY_BUDGET_MS = 120_000;
// No money dimension: the broker cannot observe spend, so it budgets what it can measure.
// Input is cumulative across agent turns. Exact provider token usage is only known after a send;
// canonical UTF-8 bytes are the only safe pre-send upper bound, but routinely overstate English
// JSON by 4-6x. Read-only work therefore defaults to metered_best_effort input: it may overshoot
// by at most one controller-bounded request, then terminates. Effect-capable work keeps the strict
// byte-safe hard reservation because false denial is preferable to unbounded effects. A default
// 16k cumulative *output* cap previously killed ordinary read-only audits after useful model
// turns; leave output uncapped cumulatively unless the caller actually declares a hard cap.
// The 16k value remains the bounded per-request hint and the effect-capable default safety cap.
export const DEFAULT_BUDGET = Object.freeze({ maxInputTokens: 1_000_000, maxOutputTokens: 16_000, maxAttempts: 8 });

/**
 * Keyword evidence for each capability beyond plain text generation. Matching is intentionally
 * shallow: the controller supplies the task description, so this is a convenience derivation,
 * not a security boundary. `constraints.requiredCapabilities` overrides it outright.
 */
const CAPABILITY_EVIDENCE = Object.freeze([
  Object.freeze({
    capability: "code_reasoning",
    pattern: /\b(code|codebase|refactor|patch|diff|debug|bug|implement|function|class|module|api|test|tests|compile|build|lint|type|regression|migrat\w*|schema|query|algorithm)\b/i,
  }),
  Object.freeze({
    capability: "large_context",
    pattern: /\b(whole|entire|full|across|repo|repository|project|codebase|monorepo|audit|survey|sweep|every file|all files|architecture)\b/i,
  }),
  Object.freeze({
    capability: "vision_input",
    // Broad words such as "design", "diagram" or "chart" frequently describe text-only
    // architecture work. Requiring vision for those words stranded healthy text-only routes.
    // Callers with an actual image can always request vision_input explicitly.
    pattern: /\b(image|screenshot|screen shot|photo|picture|ocr)\b/i,
  }),
]);

/** Effect-capable work is never routed to the weakest class, whatever the wording suggests. */
const EFFECT_EVIDENCE = /\b(apply|write|commit|push|deploy|publish|delete|mutate|create file|modify)\b/i;

function boundedText(value, limit = 4_000) {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function deny(reason) {
  return Object.freeze({ action: "deny", reason: SAFE_REASON.test(reason) ? reason : "model selection failed" });
}

/**
 * Derive what a task needs from its description plus explicit controller constraints.
 * Explicit constraints always win: the description is a hint, never an authority.
 */
export function deriveTaskRequirement(taskDescription, constraints = {}) {
  const text = boundedText(taskDescription);
  const explicit = constraints.requiredCapabilities;
  if (explicit !== undefined && (!Array.isArray(explicit) || explicit.some((capability) => typeof capability !== "string" || !capability))) {
    throw new Error("constraints.requiredCapabilities must be an array of capability names");
  }

  const derived = new Set(["text_generation"]);
  for (const evidence of CAPABILITY_EVIDENCE) {
    if (evidence.pattern.test(text)) derived.add(evidence.capability);
  }

  let operationClass = constraints.operationClass;
  if (operationClass === undefined) operationClass = EFFECT_EVIDENCE.test(text) ? "propose_patch" : "observe";
  if (!OPERATION_CLASSES.has(operationClass)) throw new Error(`unknown operationClass: ${operationClass}`);

  // An effect-capable child changes something outside itself. Whatever the description says,
  // it gets a class that can reason about what it is changing.
  if (EFFECT_CAPABLE.has(operationClass)) derived.add("code_reasoning");

  const admissionClass = constraints.admissionClass ?? "work";
  if (!ADMISSION_CLASSES.has(admissionClass)) throw new Error(`unknown admissionClass: ${admissionClass}`);

  const capabilities = explicit === undefined ? [...derived] : [...new Set(["text_generation", ...explicit])];
  return Object.freeze({
    capabilities: Object.freeze(capabilities.sort()),
    operationClass,
    admissionClass,
    effectCapable: EFFECT_CAPABLE.has(operationClass),
  });
}

/** A missing snapshot is useful for registry-only queries, not live routing. */
function availabilityIndex(availability) {
  const index = new Map();
  if (availability === undefined) return index;
  const rows = Array.isArray(availability) ? availability : Object.entries(availability).map(([id, value]) => ({ resourceId: id, ...value }));
  for (const row of rows) {
    if (!row || typeof row.resourceId !== "string") continue;
    index.set(row.resourceId, row);
  }
  return index;
}

function usable(resourceId, live, { now, requireObservedInventory, resourceConfidence, groupConfidence }) {
  // Trustworthy route evidence is required regardless of whether the caller chose a token cap.
  if (requireObservedInventory && (resourceConfidence === "assumed" || groupConfidence === "assumed")) return false;
  if (live === undefined) return true;
  if (live.retiring === true || live.retiring === 1) return false;
  if (live.state !== undefined && live.state !== "healthy" && live.state !== "unknown") return false;
  if (Number.isFinite(live.cooldownUntil) && Number.isFinite(now) && live.cooldownUntil > now) return false;
  // Unknown means the last observation failed, not that the credential can never recover.
  // Once its bounded retry delay expires the broker may admit exactly one half-open probe for
  // the capacity group. Do not select another sibling while that probe is already in flight.
  if (live.state === "unknown" && live.probeLeaseId) return false;
  if (live.breakerState === "cooling_down" && Number.isFinite(live.groupCooldownUntil) && Number.isFinite(now) && live.groupCooldownUntil > now) return false;
  if (live.breakerState === "cooling_down" && live.probeLeaseId) return false;
  return true;
}


/** Legacy fallback is only available outside governed production routing. */
function currencyIndex(currency) {
  const index = new Map();
  if (currency === undefined || currency === null) return index;
  for (const [id, fact] of Object.entries(currency)) {
    if (fact && typeof fact === "object") index.set(id, fact);
  }
  return index;
}

/** Per-pool pressure from pi-multi-account. Missing evidence is not exhaustion. */
export const POOL_PRESSURE_PERCENT = 98;

function poolIndex(pools) {
  const index = new Map();
  if (pools === undefined || pools === null) return index;
  for (const [id, fact] of Object.entries(pools)) {
    if (fact && typeof fact === "object") index.set(id, fact);
  }
  return index;
}

/** A pool at/over the pressure line with its reset still ahead must not take new work. */
export function poolBlocksWork(fact, now = Date.now()) {
  if (!fact || typeof fact !== "object") return false;
  const usedPercent = Number(fact.usedPercent);
  const resetAt = Number(fact.resetAt);
  return Number.isFinite(usedPercent) && usedPercent >= POOL_PRESSURE_PERCENT
    && Number.isFinite(resetAt) && resetAt > now;
}

function rankResources(entries, learnedRanker, capabilities, rankingOptions, governed, evidence) {
  const baseline = [...entries].sort((a,b) => {
    const confidence = (CONFIDENCE_RANK[a.resource.confidence] ?? 3) - (CONFIDENCE_RANK[b.resource.confidence] ?? 3);
    // Only the ungoverned, capability-only library fallback has a notion of cheapest profile.
    const fallback = governed
      ? Number(a.provenance?.billingPool === 'native_metered') - Number(b.provenance?.billingPool === 'native_metered')
      : a.profile.extra - b.profile.extra || (a.generation ?? 0) - (b.generation ?? 0);
    return confidence || fallback || a.tie.localeCompare(b.tie) || a.id.localeCompare(b.id);
  });
  if (evidence) orderByTask(baseline,{...evidence,capabilities});
  if (typeof learnedRanker !== "function") return baseline;
  let ordered;
  try {
    ordered = learnedRanker({resourceIds:baseline.map(e => e.id), capabilities,
      efforts:new Map(baseline.map(e => [e.id,effectiveThinkingLevel(e.resource.model ?? parseResourceModel(e.id), e.thinking)])),
      ...rankingOptions});
  } catch { return baseline; }
  if (!Array.isArray(ordered) || ordered.length !== baseline.length) return baseline;
  const positions = new Map(ordered.map((id, index) => [id, index]));
  if (positions.size !== baseline.length || baseline.some(e => !positions.has(e.id))) return baseline;
  if (ordered[0] !== baseline[0].id) entries.find(e => e.id === ordered[0]).basis = "local_ranker";
  return baseline.sort((left, right) => positions.get(left.id) - positions.get(right.id));
}

/** Capabilities are requirements, not negative evidence about a more versatile model. */
function candidateProfiles(registry, required) {
  const candidates = [];
  for (const [id, profile] of Object.entries(registry.profiles ?? {})) {
    if (profile?.status !== "approved") continue;
    const supports = profile.supports ?? [];
    if (!required.every((capability) => supports.includes(capability))) continue;
    candidates.push({ id, supports, extra: supports.length - required.length });
  }
  return candidates.sort((left, right) => (left.extra - right.extra) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

function buildBudget(constraints, { effectCapable = false } = {}) {
  const requested = constraints.budget ?? {};
  for (const field of ["maxInputTokens", "maxOutputTokens"]) {
    if (requested[field] !== undefined && (!Number.isSafeInteger(requested[field]) || requested[field] < 1)) {
      throw new Error(`${field} must be a positive safe integer`);
    }
  }
  const budget = { ...DEFAULT_BUDGET, ...requested };
  const explicitInputCap = Object.hasOwn(requested, "maxInputTokens");
  const explicitOutputCap = Object.hasOwn(requested, "maxOutputTokens");
  // Declared token caps and effect safety defaults are enforced; ordinary read-only work meters
  // usage without invented cumulative input/output stops. Money is not — no provider exposes a synchronous spend ledger, and subscription
  // accounts have no per-request price at all. The prior money cap asked resources for a
  // guarantee none could honestly declare, which left the effect path unroutable on the real
  // fleet. What protects an effect is the blocking behavioral monitor, pinned extension
  // attestation, and controller verification of the result; efficiency is measured afterward
  // from verified tokens, latency, and attempts.
  if (!Number.isSafeInteger(budget.maxAttempts) || budget.maxAttempts < 1 || budget.maxAttempts > 32) {
    throw new Error("maxAttempts must be an integer between 1 and 32");
  }
  if (Object.hasOwn(budget, "maxCostMicros") || Object.hasOwn(constraints.budget?.enforcement ?? {}, "cost")) {
    throw new Error("money budgets are not supported; constrain input/output tokens and learn efficiency from verified outcomes");
  }
  const enforcement = requested.enforcement ?? {
    input: effectCapable ? "hard" : "metered_best_effort",
    output: effectCapable || explicitOutputCap ? "hard" : "unavailable",
  };
  return Object.freeze({
    ...((effectCapable || explicitInputCap || enforcement.input === "hard") && Number.isSafeInteger(budget.maxInputTokens)
      ? { maxInputTokens: budget.maxInputTokens } : {}),
    ...((effectCapable || explicitOutputCap || enforcement.output === "hard") && Number.isSafeInteger(budget.maxOutputTokens)
      ? { maxOutputTokens: budget.maxOutputTokens } : {}),
    maxAttempts: budget.maxAttempts,
    enforcement: Object.freeze({ ...enforcement }),
  });
}

/** Compare all sufficient routes, then pin one profile and effort for the lease. */
export function selectModelForTask({ taskDescription, registry, constraints = {}, availability, currency, pools, preferences, modelEvidence, learnedRanker, enforceQuality = false, enforceProvenance = false, now } = {}) {
  if (!registry?.profiles || !registry?.resources) throw new Error("selectModelForTask requires a broker registry");
  if (constraints !== undefined && (typeof constraints !== "object" || constraints === null || Array.isArray(constraints))) {
    throw new Error("selectModelForTask constraints must be an object");
  }

  const requirement = deriveTaskRequirement(taskDescription, constraints);
  const admissionMode = apexAdmissionKind(constraints.apexAdmission);
  const budget = buildBudget(admissionMode === "rescue" ? {
    ...constraints, budget: { ...constraints.budget, maxAttempts: Math.min(constraints.budget?.maxAttempts ?? 2, 2) },
  } : constraints, { effectCapable: requirement.effectCapable });
  // Route evidence is independent of output budgeting: removing an implicit hard cap must
  // never admit an assumed account that the old default would have rejected.
  const requireObservedInventory = true;
  const live = availabilityIndex(availability);
  const currencyLookup = currencyIndex(currency);
  const poolLookup = poolIndex(pools);
  const evaluationNow = Number.isFinite(now) ? now : Date.now();
  const excluded = new Set(Array.isArray(constraints.excludeResources) ? constraints.excludeResources : []);
  // An inherited identity pins the model and subscription family, not one account slot. Account
  // aliases are interchangeable capacity for the same model; pinning account-7 here made a dead
  // slot strand work even while account-2…6 were live. Every other gate still applies normally.
  const requiredIdentity = constraints.requireModelIdentity;
  const allowSiblingAccounts = constraints.allowSiblingAccounts === true;
  if (requiredIdentity !== undefined
    && (typeof requiredIdentity?.provider !== "string" || typeof requiredIdentity?.modelId !== "string")) {
    throw new Error("constraints.requireModelIdentity must be {provider, modelId}");
  }
  const allowedProviders = Array.isArray(constraints.allowedProviders) && constraints.allowedProviders.length > 0
    ? new Set(constraints.allowedProviders)
    : undefined;

  const profiles = candidateProfiles(registry, requirement.capabilities);
  if (profiles.length === 0) return deny("no approved profile supports the required capabilities");
  const modelTier = admissionMode ? "apex" : taskModelTier(requirement, constraints.modelTier);
  if (modelTier === "apex" && !admissionMode) return deny("apex requires controller admission");
  const preferenceEntries = preferences?.tiers?.[modelTier] ?? [];

  const thinking = constraints.routingRequestedThinking ?? 'off';
  const auto = constraints.routingThinkingMode === 'auto' && thinking === 'off' && !constraints.jevActivePreference;
  const eligibleEfforts = new Set();
  let sawLegacy = false;
  let poolExcluded = false;
  const buildTiers = (includeLegacy, userOnly = false) => {
    const entries = [];
    for (const profile of profiles) {
      for (const [id, resource] of Object.entries(registry.resources)) {
        if (resource?.profile !== profile.id) continue;
        if (excluded.has(id)) continue;
        // Request constraints may narrow, never replace, the owner boundary.
        if (preferences?.allowedProviders && !preferences.allowedProviders.includes(resource.model?.provider)) continue;
        if (allowedProviders && !allowedProviders.has(resource.model?.provider ?? id)) continue;
        const identity = resource.model ?? parseResourceModel(id);
        const quality = qualityForModel(identity);
        if (quality === "apex" && !apexAdmissionAllows(constraints.apexAdmission, identity, taskDescription)) continue;
        if (admissionMode && (quality !== "apex" || !apexAdmissionAllows(constraints.apexAdmission, identity, taskDescription))) continue;
        if (requiredIdentity
          && ((allowSiblingAccounts
            ? baseRouteProvider(identity?.provider) !== baseRouteProvider(requiredIdentity.provider)
            : identity?.provider !== requiredIdentity.provider)
            || identity?.modelId !== requiredIdentity.modelId)) continue;
        const explicitlyAllowed = Boolean(admissionMode === "owner_primary"
          || (userOnly && identity && preferenceMatches(preferenceEntries, identity)));
        if (userOnly && !explicitlyAllowed) continue;
        // Empty user tiers mean controller auto mode, not "any model the aggregator happens
        // to list". Require the researched quality floor before efficiency ranking can participate.
        const fact = currencyLookup.get(id);
        const meetsQuality = Boolean(identity && meetsQualityFloor({ ...identity, generation: fact?.generation }, modelTier));
        if (enforceQuality && !userOnly && !meetsQuality) continue;
        let provenance;
        if (enforceProvenance) {
          const eligibility = evaluateRouteEligibility({
            identity, resource, currencyFact: fact, explicitlyAllowed, requestedTier: modelTier, meetsQuality,
          });
          if (!eligibility.eligible) {
            if (eligibility.provenance.freshness !== "current") sawLegacy = true;
            continue;
          }
          provenance = eligibility.provenance;
        } else if (fact?.legacy === true) {
          if (!includeLegacy) { sawLegacy = true; continue; }
        }
        const group = registry.capacityGroups?.[resource.capacityGroup];
        if (enforceProvenance && Array.isArray(availability) && !live.has(id)) continue;
        if (!usable(id, live.get(id), {
          now:evaluationNow,
          requireObservedInventory,
          resourceConfidence: resource.confidence,
          groupConfidence: group?.confidence,
        })) continue;
        // A prepaid pool at the top of its allowance is not capacity; ending here is what keeps
        // one pool's exhaustion from spending a sibling pool's cooldown on the same account.
        if (resource.pool && poolBlocksWork(poolLookup.get(resource.pool), evaluationNow)) {
          poolExcluded = true;
          continue;
        }
        const supported = resource.catalog?.efforts?.supported;
        if (supported && !supported.includes(thinking)) {
          for (const level of supported) eligibleEfforts.add(level);
          continue;
        }
        // Stable per-task tie break, one identity per model even with many accounts.
        const tie = enforceProvenance && !userOnly && !requiredIdentity && !admissionMode
          ? createHash('sha256').update(JSON.stringify([constraints.promptDigest,provenance.baseProvider,identity.modelId])).digest('hex') : '';
        entries.push({ id, resource, generation: fact?.generation, provenance, profile, thinking, tie });
      }
    }
    if (!entries.length) return [];
    const ranked = rankResources(entries, userOnly || admissionMode ? undefined : learnedRanker,
      requirement.capabilities, {context: constraints.learningContext,
        ...(constraints.allowExploration && !requiredIdentity ? {selectionId:constraints.taskId, explore:true} : {})},
      enforceProvenance || enforceQuality, admissionMode || constraints.jevActivePreference ? undefined : {
        modelEvidence, now:evaluationNow, taskClass:constraints.routingTaskClass, thinking, auto, tier:modelTier,
        explicitFrontier:constraints.modelTier === 'frontier',
      }).sort((left, right) => {
      // inherit_model means “use what is demonstrably working for the parent”, then keep
      // sibling subscription accounts as recovery capacity. Alphabetic slot ordering sent
      // an account-5 parent to stale account-2/3 and spent both bounded attempts on 429s.
      if (requiredIdentity && allowSiblingAccounts) {
        const exactRank = (entry) => {
          const model = entry.resource.model ?? parseResourceModel(entry.id);
          return model?.provider === requiredIdentity.provider ? 0 : 1;
        };
        const inheritedOrder = exactRank(left) - exactRank(right);
        if (inheritedOrder !== 0) return inheritedOrder;
      }
      if (!admissionMode) return 0;
      const anchor = constraints.apexAnchor ?? { modelId: "gpt-6-astra" };
      const priority = (entry) => {
        const model = entry.resource.model ?? parseResourceModel(entry.id);
        if (model.modelId === anchor.modelId) return 0;
        return model.modelId.startsWith(anchor.modelId.startsWith("gpt-") ? "gpt-" : "claude-") ? 1 : 2;
      };
      return priority(left) - priority(right);
    });
    // Keep only contiguous runs. For A1 > B2 > A3 a busy A1 must not
    // let the broker lease A3 before considering the other profile B2.
    const runs = [];
    for (const entry of ranked) {
      const first = runs.at(-1)?.[0];
      if (first?.profile !== entry.profile || first.thinking !== entry.thinking) runs.push([]);
      runs.at(-1).push(entry);
    }
    return runs.map(members => Object.freeze({
      profile: members[0].profile.id,
      supports: Object.freeze([...members[0].profile.supports]),
      capacityGroups: Object.freeze([...new Set(members.map(entry => entry.resource.capacityGroup))]),
      resources: Object.freeze(members.map(entry => Object.freeze({
        resourceId: entry.id,
        capacityGroup: entry.resource.capacityGroup,
        confidence: entry.resource.confidence,
        ...(auto && entry.thinking !== 'off' ? {autoThinking:entry.thinking} : {}),
        ...(entry.comparison ? {comparison:entry.comparison} : {}),
        ...(entry.basis ? {basis:entry.basis} : {}),
        ...(entry.protocol ? {protocol:entry.protocol} : {}),
        ...(entry.generation !== undefined ? { generation: entry.generation } : {}),
        ...(entry.resource.model ? { model: Object.freeze({ ...entry.resource.model }) } : {}),
        ...(entry.provenance ? { provenance: Object.freeze({ ...entry.provenance }) } : {}),
      }))),
    }));
  };

  // An explicit pool never widens under governed routing.
  let preferenceSource = preferenceEntries.length > 0 ? "user" : "auto";
  let tiers = buildTiers(false, preferenceEntries.length > 0);
  if (tiers.length === 0 && preferenceEntries.length > 0 && !enforceProvenance) {
    preferenceSource = "auto_user_tier_unavailable";
    tiers = buildTiers(false);
  }
  let legacyFallback = false;
  if (tiers.length === 0 && sawLegacy && !enforceProvenance) {
    // Last resort, and visible: the whole current fleet is unusable, so history gets one
    // chance — marked, so the route trail shows the harness ran on a stale model knowingly.
    preferenceSource = "legacy_emergency";
    tiers = buildTiers(true);
    legacyFallback = tiers.length > 0;
  }

  if (tiers.length === 0) {
    if (eligibleEfforts.size) {
      const levels = THINKING_LEVELS.filter(level => eligibleEfforts.has(level));
      const requested = THINKING_LEVELS.includes(thinking) ? thinking : "unknown";
      return deny(`no eligible route supports the requested reasoning effort ${requested}. Supported ${levels.join(" ")}`);
    }
    if (preferences?.allowedProviders) return deny("no eligible route within the owner provider allowlist");
    if (requiredIdentity) return deny("inherited model has no current eligible account route");
    if (enforceProvenance && preferenceEntries.length > 0) return deny("explicit model pool has no current eligible route");
    if (enforceProvenance) return deny("no current subscription native resource serves the required capabilities");
    return deny("no live resource with measured or observed inventory serves the required capabilities");
  }

  const chosen = tiers[0];
  const preferred = chosen.resources[0];
  const expectedModel = preferred.model ?? parseResourceModel(preferred.resourceId);
  if (!expectedModel) return deny("selected resource carries no provider and model identity");

  // The broker leases inside the contracted class, so the class alone is not enough: without
  // an explicit allow-list it can hand back a resource this selector deliberately filtered out
  // (legacy or below the quality floor). Carry the vetted candidates into the contract.
  const contract = buildContract({
    requirement,
    budget,
    profile: chosen.profile,
    constraints,
    allowedResources: chosen.resources.map((entry) => entry.resourceId),
  });
  if (typeof contract === "string") return deny(contract);

  return Object.freeze({
    action: "allow",
    contract,
    expectedModel: Object.freeze({ ...expectedModel }),
    selection: Object.freeze({
      profile: chosen.profile,
      resourceId: preferred.resourceId,
      capacityGroup: preferred.capacityGroup,
      confidence: preferred.confidence,
      capabilities: requirement.capabilities,
      // Additional capabilities on the winning model; not a quality penalty.
      escalated: chosen.supports.length > requirement.capabilities.length,
      candidateCount: chosen.resources.length,
      eligibleCount: tiers.reduce((n,t) => n+t.resources.length,0),
      rankingBasis: preferred.basis ?? (requiredIdentity || admissionMode || preferenceSource==='user' ? 'policy' : 'fallback'),
      ...(preferred.autoThinking ? {autoThinking:preferred.autoThinking} : {}),
      ...(preferred.comparison ? {comparison:preferred.comparison} : {}),
      ...(preferred.protocol ? {protocol:preferred.protocol} : {}),
      capacityGroupCount: chosen.capacityGroups.length,
      modelTier,
      ...(admissionMode ? { admissionMode } : {}),
      preferenceSource,
      policyGeneration: modelPolicyGeneration(preferences ?? { schemaVersion: 0 }),
      ...(preferred.provenance ? {
        providerClass: preferred.provenance.providerClass,
        modelDeveloper: preferred.provenance.modelDeveloper,
        billingPool: preferred.provenance.billingPool,
        nativeToRoute: preferred.provenance.nativeToRoute,
        freshness: preferred.provenance.freshness,
        freshnessSource: preferred.provenance.freshnessSource,
        ...(preferred.provenance.freshnessEvaluatedAt ? { freshnessEvaluatedAt: preferred.provenance.freshnessEvaluatedAt } : {}),
      } : {}),
      // Inform the controller that at least one otherwise compatible route was deliberately
      // excluded for currency. This is diagnostic provenance, never a reason to revive it.
      ...(sawLegacy ? { legacyExcluded: true } : {}),
      // Same visibility for pool pressure: the exclusion is a capacity fact, not a quality or
      // provenance verdict, and the route becomes usable again at the pool's reset.
      ...(poolExcluded ? { poolExcluded: true } : {}),
      ...(legacyFallback ? { legacyFallback: true } : {}),
    }),
    alternatives: Object.freeze(tiers.slice(1)),
    tier: chosen,
  });
}

/**
 * A resource id built by catalogToBrokerRegistry is `${provider}/${modelId}` and a model id may
 * itself contain slashes, so the split is on the first separator only.
 */
export function parseResourceModel(resourceId) {
  if (typeof resourceId !== "string") return undefined;
  const separator = resourceId.indexOf("/");
  if (separator < 1 || separator === resourceId.length - 1) return undefined;
  return { provider: resourceId.slice(0, separator), modelId: resourceId.slice(separator + 1) };
}

/** Map a leased resource back to the concrete model the child must run on. */
export function createResourceModelResolver(registry) {
  const table = new Map();
  for (const [id, resource] of Object.entries(registry?.resources ?? {})) {
    const model = resource?.model ?? parseResourceModel(id);
    if (model) table.set(id, Object.freeze({ ...model }));
  }
  return (resourceId) => table.get(resourceId) ?? parseResourceModel(resourceId);
}

function buildContract({ requirement, budget, profile, constraints, allowedResources }) {
  const taskId = constraints.taskId;
  if (typeof taskId !== "string" || !TASK_ID.test(taskId)) return "contract requires a bounded taskId";
  const promptDigest = constraints.promptDigest;
  if (typeof promptDigest !== "string" || !SHA256.test(promptDigest)) return "contract requires the exact child promptDigest";

  const doneWhen = constraints.doneWhen ?? defaultDoneWhen(requirement.operationClass);
  if (!Array.isArray(doneWhen) || doneWhen.length < 1 || doneWhen.length > 20
    || doneWhen.some((criterion) => typeof criterion !== "string" || criterion.length < 1 || criterion.length > 500 || /[\0\r\n]/.test(criterion))) {
    return "contract requires 1 to 20 bounded doneWhen criteria";
  }

  const latencyBudgetMs = constraints.latencyBudgetMs ?? DEFAULT_LATENCY_BUDGET_MS;
  if (!Number.isSafeInteger(latencyBudgetMs) || latencyBudgetMs < 1) return "contract requires a positive latencyBudgetMs";

  // The broker enforces this too, but failing here names the missing cap instead of returning
  // a generic policy denial after a round trip.
  for (const [dimension, enforcement] of Object.entries(budget.enforcement ?? {})) {
    const cap = { input: budget.maxInputTokens, output: budget.maxOutputTokens }[dimension];
    if (enforcement === "hard" && (!Number.isSafeInteger(cap) || cap <= 0)) return `hard ${dimension} enforcement requires a positive declared cap`;
  }

  return Object.freeze({
    taskId,
    operationClass: requirement.operationClass,
    admissionClass: requirement.admissionClass,
    promptDigest,
    doneWhen: Object.freeze([...doneWhen]),
    latencyBudgetMs,
    capability: Object.freeze({
      minimumProfile: profile,
      required: requirement.capabilities,
      downgradePolicy: "forbid",
      ...(Array.isArray(allowedResources) && allowedResources.length > 0
        ? { allowedResources: Object.freeze([...allowedResources]) }
        : {}),
    }),
    budget,
    ...(constraints.leaseTtlMs === undefined ? {} : { leaseTtlMs: constraints.leaseTtlMs }),
    ...(constraints.recovery === undefined ? {} : { recovery: constraints.recovery }),
  });
}

function defaultDoneWhen(operationClass) {
  return EFFECT_CAPABLE.has(operationClass)
    ? ["Return the proposed change with controller-verifiable evidence for every claimed effect"]
    : ["Return the requested finding with controller-verifiable evidence references"];
}

/** Registry, health, policy and public evidence readers are sampled per selection. */
export function createSelectContract({ registry, availability, currency, pools, preferences, modelEvidence, learnedRanker, enforceQuality = false, enforceProvenance = false, constraints = {}, now = () => Date.now() } = {}) {
  if (registry === undefined) throw new Error("createSelectContract requires a registry or a registry provider");
  const readRegistry = typeof registry === "function" ? registry : () => registry;
  const readAvailability = typeof availability === "function" ? availability : () => availability;
  const readCurrency = typeof currency === "function" ? currency : () => currency;
  const readPools = typeof pools === "function" ? pools : () => pools;
  const readPreferences = typeof preferences === "function" ? preferences : () => preferences;
  if (learnedRanker !== undefined && typeof learnedRanker !== "function") throw new Error("createSelectContract learnedRanker must be a function");

  return (request) => {
    const capabilityRequest = request?.capabilityRequest ?? {};
    const merged = {
      ...constraints,
      ...capabilityRequest,
      taskId: capabilityRequest.taskId ?? constraints.taskId ?? request?.childId,
      promptDigest: request?.promptDigest,
    };
    return selectModelForTask({
      taskDescription: capabilityRequest.taskDescription ?? "",
      registry: readRegistry(),
      availability: readAvailability(),
      currency: readCurrency(),
      pools: readPools(),
      preferences: readPreferences(),
      modelEvidence: typeof modelEvidence === 'function' ? modelEvidence() : modelEvidence,
      learnedRanker,
      enforceQuality,
      enforceProvenance,
      constraints: merged,
      now: now(),
    });
  };
}
