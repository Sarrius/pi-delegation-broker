/** Some families reject disabling reasoning (e.g. GLM-5.x). Use their
 * minimum without treating a mode mismatch as an unhealthy account. */
const ALWAYS_REASONING = Object.freeze([
  Object.freeze({ provider: /^zai$/, model: /^glm-5\./ }),
  Object.freeze({ provider: /^openrouter$/, model: /^z-ai\/glm-5\./ }),
  // Aggregator endpoints that publish reasoning as mandatory answer 400 on an explicit "off".
  Object.freeze({ provider: /^openrouter$/, model: /thinking/i }),
]);

const LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Pi may silently clamp an unsupported level. The selector and both native
// boundaries must agree. 'off' is the existing omit-effort request, not a
// claim that a provider can turn internal reasoning off.
export function nativeEfforts(model, provider = model.provider, api = model.api) {
  const {reasoning, thinkingLevelMap: map, compat} = model;
  const codex = /^openai-codex(?:-account-\d+)?$/.test(provider);
  const unsupported = api === 'openai-completions'
    && (!compat?.thinkingFormat || compat.thinkingFormat === 'openai')
    && (compat?.supportsReasoningEffort === false || (/^cursor(?:-account-\d+)?$/.test(provider)
      && (reasoning !== true || compat?.supportsReasoningEffort !== true)));
  const supported = LEVELS.filter(level => {
    if (level === 'off') return true;
    if (reasoning === false || unsupported || map?.[level] === null) return false;
    if (codex && level === 'low' && !(api === 'openai-codex-responses' && reasoning === true && map?.low === 'low')) return false;
    if (['xhigh','max'].includes(level) && !map?.[level]) return false;
    return !LEVELS.includes(map?.[level]) || map[level] === level;
  });
  // Automatic increases require affirmative, exact local metadata. A public
  // catalog must never enable a level the native runtime did not advertise.
  const automatic = supported.filter(l => l !== 'off' && reasoning === true && map?.[l] === l);
  return Object.freeze({supported:Object.freeze(supported), automatic:Object.freeze(automatic)});
}

export function validAutoSelection(selection, request) {
  const level = selection?.autoThinking;
  if (['lookup','summary'].includes(request?.routingTaskClass)) return false;
  if (request?.modelTier === 'cheap' || selection?.modelTier === 'cheap') return ['minimal','low'].includes(level);
  if (['minimal','low','medium','high'].includes(level)) return true;
  return ['xhigh','max'].includes(level) && request?.modelTier === 'frontier'
    && selection.modelTier === 'frontier' && selection.comparison === 'model_effort' && !!selection.protocol
    && ['native_subscription','included_subscription'].includes(selection.billingPool);
}

/** True when the model refuses an explicitly disabled reasoning mode. */
export function requiresReasoning({ provider, modelId } = {}) {
  if (typeof provider !== "string" || typeof modelId !== "string") return false;
  return ALWAYS_REASONING.some((rule) => rule.provider.test(provider) && rule.model.test(modelId));
}

/**
 * Resolve the thinking level actually sent to the child. Only an unusable "off"/"minimal" is
 * raised, and only to the weakest level the provider documents as accepted; a caller asking
 * for more reasoning is never silently reduced.
 */
export function effectiveThinkingLevel(identity, requested = "off") {
  const level = LEVELS.includes(requested) ? requested : "off";
  if (!requiresReasoning(identity)) return level;
  return LEVELS.indexOf(level) < LEVELS.indexOf("low") ? "low" : level;
}
