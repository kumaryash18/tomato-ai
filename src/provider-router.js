"use strict";

/**
 * Provider selection, chaos injection, and per-provider circuit breakers.
 * Routing order follows the team policy, honors explicit local model requests,
 * and always keeps local providers as last-resort fallbacks.
 */

const { providers, chaosProviderNames } = require("./config");

const breakers = new Map(providers.map(p => [p.name, { failures: 0, openUntil: 0, halfOpen: false }]));

function routeProviders(policy, requestedModel) {
  const configured = providers.filter(p => !p.local && p.apiKey);
  if (policy === "fastest") configured.sort((a, b) => (a.name === "groq" ? -1 : 0) - (b.name === "groq" ? -1 : 0));
  else if (policy === "best-quality") configured.sort((a, b) => b.quality - a.quality);
  else configured.sort((a, b) => a.cost - b.cost);
  if (requestedModel && requestedModel !== "auto") {
    const localProvider = providers.find(p => p.local && (p.name === requestedModel || p.model === requestedModel));
    if (localProvider) return [localProvider, ...providers.filter(p => p.local && p !== localProvider)];
    const namedIndex = configured.findIndex(p => p.name === requestedModel || p.model === requestedModel);
    if (namedIndex > 0) configured.unshift(...configured.splice(namedIndex, 1));
  }
  return [...configured, ...providers.filter(p => p.local)];
}

// Parses the `x-tomato-chaos: fail-provider=<name>` test header.
function parseChaos(req) {
  const match = /^fail-provider=([a-z0-9_-]+)$/i.exec(req.headers["x-tomato-chaos"] || "");
  const providerName = match ? match[1].toLowerCase() : "";
  return chaosProviderNames.has(providerName) ? providerName : "";
}

function breakerAvailable(providerName) {
  const state = breakers.get(providerName);
  if (!state) return true;
  if (state.openUntil > Date.now()) return false;
  if (state.openUntil > 0) {
    if (state.halfOpen) return false;
    state.halfOpen = true;
  }
  return true;
}

function recordProviderSuccess(providerName) {
  const state = breakers.get(providerName);
  if (state) {
    state.failures = 0;
    state.openUntil = 0;
    state.halfOpen = false;
  }
}

function recordProviderFailure(providerName) {
  const state = breakers.get(providerName);
  if (!state) return;
  const failedProbe = state.halfOpen;
  state.halfOpen = false;
  state.failures += 1;
  if (failedProbe || state.failures >= 3) {
    state.openUntil = Date.now() + 15000;
    state.failures = 0;
  }
}

module.exports = {
  breakers,
  routeProviders,
  parseChaos,
  breakerAvailable,
  recordProviderSuccess,
  recordProviderFailure
};
