"use strict";

/**
 * Core completion pipeline: policy checks, cache lookup, budget reservation,
 * provider failover/retries, schema repair, settlement, and trace emission.
 * Also hosts the background eval runner that reuses the same pipeline.
 */

const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { GEMINI_EMBEDDING_COST, providers } = require("./config");
const { db, getTeam } = require("./db");
const { cleanMessages, logProviderEvent, redact, redactStrings, safeProviderError } = require("./privacy");
const { countTokens, estimateCost, messageText, now, renderTemplate } = require("./utils");
const { embedText, getCached, setCached } = require("./cache");
const {
  breakers,
  breakerAvailable,
  parseChaos,
  recordProviderFailure,
  recordProviderSuccess,
  routeProviders
} = require("./provider-router");
const { callProvider, validateSchema } = require("./provider-client");
const { releaseStreamingBudget, reserveStreamingBudget, settleStreamingBudget } = require("./budget");
const { pushTrace } = require("./traces");

function isBlocked(messages, topics) {
  const text = messageText(messages).toLowerCase();
  return topics.find(topic => topic && text.includes(String(topic).toLowerCase()));
}

/**
 * Executes one chat completion through the full gateway pipeline.
 * `options` allows callers to supply a pre-made streaming budget reservation,
 * bypass tracing/cache (evals), or receive streamed deltas via onDelta.
 */
async function runCompletion(req, team, body, options = {}) {
  const started = Date.now();
  const requestId = options.requestId || crypto.randomUUID();
  let providerElapsedMs = 0;
  let streamForwardingMs = 0;
  const trace = value => { if (!options.noTrace) pushTrace(value); };
  const safeMessages = cleanMessages(body.messages || []);
  const blocked = isBlocked(safeMessages, JSON.parse(team.blocked_topics || "[]"));
  if (blocked) {
    trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
      promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: Date.now() - started,
      cacheHit: false, fallback: false, status: 400, createdAt: now() });
    throw Object.assign(new Error("Request violates the team's blocked-topics policy"), { status: 400, code: "blocked_topic" });
  }

  const request = { ...body, messages: safeMessages, tools: body.tools ? redactStrings(body.tools) : undefined };
  const cacheable = !body.stream && !body.tools && !body.response_format && body.temperature === 0;
  const cacheEnabled = cacheable && !options.bypassCache;
  const exactCached = cacheEnabled ? getCached(team.id, request, null, team.policy) : null;
  if (cacheEnabled && !exactCached && !options.noTrace) {
    const current = getTeam.get(team.id);
    if (current && (current.tokens_used >= current.token_budget || current.spent_inr >= current.budget_inr)) {
      const tokenLimit = current.tokens_used >= current.token_budget;
      trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
        promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: Date.now() - started,
        cacheHit: false, fallback: false, status: 429, createdAt: now() });
      throw Object.assign(new Error(tokenLimit ? "Team token budget exhausted" : "Team budget exhausted"), {
        status: 429, code: tokenLimit ? "token_budget_exceeded" : "budget_exceeded"
      });
    }
  }
  const embedding = cacheEnabled && !exactCached ? await embedText(messageText(safeMessages)) : null;
  const query = embedding && embedding.vector;
  const embeddingTokens = embedding ? embedding.tokens : 0;
  const embeddingCost = embeddingTokens
    ? embeddingTokens * GEMINI_EMBEDDING_COST / 1000
    : 0;
  if (embeddingTokens) {
    const charged = db.prepare(`UPDATE teams SET spent_inr = spent_inr + ?, tokens_used = tokens_used + ?
      WHERE id = ? AND spent_inr + ? <= budget_inr AND tokens_used + ? <= token_budget`)
      .run(embeddingCost, embeddingTokens, team.id, embeddingCost, embeddingTokens).changes === 1;
    if (!charged) {
      trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: "gemini",
        promptTokens: 0, completionTokens: 0, embeddingTokens, costInr: 0,
        latencyMs: Date.now() - started, cacheHit: false, fallback: false, status: 429, createdAt: now() });
      const current = getTeam.get(team.id);
      const tokenLimit = current && current.tokens_used + embeddingTokens > current.token_budget;
      throw Object.assign(new Error(tokenLimit ? "Team token budget exhausted" : "Team budget exhausted"), {
        status: 429, code: tokenLimit ? "token_budget_exceeded" : "budget_exceeded"
      });
    }
  }
  let cached = null;
  if (cacheEnabled) {
    cached = exactCached || getCached(team.id, request, query, team.policy);
    if (cached) {
      logProviderEvent("cache_hit", {
        request_id: requestId,
        team_id: team.id,
        match: exactCached ? "exact" : "semantic"
      });
    }
    if (cached) {
      trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: cached.provider,
        promptTokens: 0, completionTokens: 0, embeddingTokens, costInr: embeddingCost,
        latencyMs: Date.now() - started, cacheHit: true, fallback: false, status: 200, createdAt: now() });
      const result = { ...cached.result, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
      return {
        result,
        provider: cached.provider,
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        cacheHit: true,
        latencyMs: Date.now() - started,
        providerElapsedMs,
        streamForwardingMs
      };
    }
  }

  if (!options.noTrace) {
    const current = getTeam.get(team.id);
    if (current && (current.tokens_used >= current.token_budget || current.spent_inr >= current.budget_inr)) {
      const tokenLimit = current.tokens_used >= current.token_budget;
      trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
        promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: Date.now() - started,
        cacheHit: false, fallback: false, status: 429, createdAt: now() });
      throw Object.assign(new Error(tokenLimit ? "Team token budget exhausted" : "Team budget exhausted"), {
        status: 429, code: tokenLimit ? "token_budget_exceeded" : "budget_exceeded"
      });
    }
  }

  let reservation = options.reservation || null;
  if (!options.noTrace && !reservation) {
    request.max_tokens = body.max_tokens === undefined ? 1024 : body.max_tokens;
    try {
      reservation = reserveStreamingBudget(team, request, options.explicitMaxTokens);
    } catch (error) {
      trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
        promptTokens: 0, completionTokens: 0, embeddingTokens, costInr: embeddingCost,
        latencyMs: Date.now() - started, cacheHit: false, fallback: false,
        status: error.status || 500, createdAt: now() });
      throw error;
    }
  }

  const chaosProvider = parseChaos(req);
  const candidates = routeProviders(team.policy, body.model);
  const explicitLocalModel = providers.some(provider => provider.local &&
    (provider.name === body.model || provider.model === body.model));
  let selected = null;
  let output = null;
  let lastError = null;
  let attempted = 0;
  let streamOutputStarted = false;
  let streamedText = "";
  const providerFailures = [];
  const breakerSkips = [];
  for (const provider of candidates) {
    if (!breakerAvailable(provider.name)) {
      const state = breakers.get(provider.name);
      breakerSkips.push(provider.name);
      if (!options.noTrace) logProviderEvent("provider_skipped_breaker_open", {
        request_id: requestId,
        provider: provider.name,
        retry_after_ms: Math.max(0, state.openUntil - Date.now())
      });
      continue;
    }
    attempted++;
    for (let retry = 0; retry < 2; retry++) {
      try {
        if (chaosProvider === provider.name) {
          throw Object.assign(new Error(`Chaos test forced ${provider.name} to fail`), { status: 503, retryable: true });
        }
        const streamCallback = options.onDelta && !body.response_format
          ? async (delta, source) => {
            const callbackStarted = performance.now();
            try {
              const hasContent = typeof delta.content === "string" && delta.content.length > 0;
              const hasToolCall = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
              if (!hasContent && !hasToolCall) return;
              streamOutputStarted = true;
              if (typeof delta.content === "string") streamedText += delta.content;
              for (const toolCall of delta.tool_calls || []) {
                if (toolCall.function && typeof toolCall.function.arguments === "string") {
                  streamedText += toolCall.function.arguments;
                }
              }
              return await options.onDelta(delta, source);
            } finally {
              streamForwardingMs += performance.now() - callbackStarted;
            }
          }
          : null;
        const providerStarted = performance.now();
        let candidate;
        try {
          candidate = await callProvider(provider, request, false, streamCallback);
        } finally {
          providerElapsedMs += performance.now() - providerStarted;
        }
        const schemaIssue = body.response_format && body.response_format.type === "json_schema"
          ? validateSchema(candidate.message.content, body.response_format.json_schema)
          : null;
        if (schemaIssue) {
          const firstUsage = candidate.usage;
          const repairStarted = performance.now();
          let repaired;
          try {
            repaired = await callProvider(provider, {
              ...request,
              messages: [...safeMessages, { role: "system", content: `Repair the previous output: ${schemaIssue}. Match the JSON schema exactly.` }]
            }, true);
          } finally {
            providerElapsedMs += performance.now() - repairStarted;
          }
          const remainingIssue = validateSchema(repaired.message.content, body.response_format.json_schema);
          if (remainingIssue) throw Object.assign(new Error(`Output did not satisfy JSON schema after repair: ${remainingIssue}`), { status: 502 });
          candidate = {
            ...repaired,
            usage: {
              prompt_tokens: firstUsage.prompt_tokens + repaired.usage.prompt_tokens,
              completion_tokens: firstUsage.completion_tokens + repaired.usage.completion_tokens
            }
          };
        }
        recordProviderSuccess(provider.name);
        selected = provider;
        output = candidate;
        break;
      } catch (error) {
        lastError = error;
        const failure = {
          provider: provider.name,
          attempt: retry + 1,
          http_status: error.status || null,
          provider_code: error.providerCode || error.code || null,
          retryable: error.retryable !== false,
          message: safeProviderError(error, provider)
        };
        providerFailures.push(failure);
        if (!options.noTrace) logProviderEvent("provider_attempt_failed", { request_id: requestId, ...failure });
        recordProviderFailure(provider.name);
        if (streamOutputStarted) {
          const fallbackWasUsed = provider.local || providerFailures.some(item => item.provider !== provider.name);
          const partialUsage = {
            prompt_tokens: countTokens(messageText(safeMessages)),
            completion_tokens: countTokens(streamedText)
          };
          const partialCost = estimateCost(provider, partialUsage);
          if (reservation) {
            settleStreamingBudget(team.id, reservation, partialCost, partialUsage.prompt_tokens + partialUsage.completion_tokens);
          }
          trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: provider.name,
            promptTokens: partialUsage.prompt_tokens, completionTokens: partialUsage.completion_tokens,
            embeddingTokens, costInr: partialCost + embeddingCost,
            latencyMs: Date.now() - started, cacheHit: false, fallback: fallbackWasUsed,
            status: error.status || 502, createdAt: now() });
          throw error;
        }
        const breakerOpen = breakers.has(provider.name) && breakers.get(provider.name).openUntil > Date.now();
        if (error.retryable === false || retry === 1 || chaosProvider === provider.name || breakerOpen) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(50 * attempted, 200)));
      }
    }
    if (output) break;
  }
  if (!output || !selected) {
    releaseStreamingBudget(team.id, reservation);
    const status = lastError && lastError.status === 429 ? 429 : 503;
    if (!options.noTrace) logProviderEvent("provider_chain_failed", {
      request_id: requestId,
      route: team.policy,
      attempted_providers: attempted,
      failed_providers: providerFailures.map(failure => failure.provider),
      skipped_breaker_open: breakerSkips,
      message: lastError ? safeProviderError(lastError) : "No configured external provider; local fallback unavailable"
    });
    trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
      promptTokens: countTokens(messageText(safeMessages)), completionTokens: 0,
      embeddingTokens, costInr: embeddingCost,
      latencyMs: Date.now() - started, cacheHit: false,
      fallback: providerFailures.length > 0 || breakerSkips.length > 0, status, createdAt: now() });
    throw Object.assign(new Error(lastError ? lastError.message : "No available LLM provider"), { status, code: "provider_unavailable" });
  }
  if (!options.noTrace && (selected.local || providerFailures.length || breakerSkips.length)) {
    logProviderEvent("provider_fallback_selected", {
      request_id: requestId,
      route: team.policy,
      selected_provider: selected.name,
      failed_providers: [...new Set(providerFailures.map(failure => failure.provider))],
      skipped_breaker_open: breakerSkips,
      reason: providerFailures.length ? "provider_attempt_failed"
        : breakerSkips.length ? "all_configured_providers_circuit_open"
          : explicitLocalModel ? "explicit_local_model"
            : "no_external_provider_configured"
    });
  }

  const fallbackUsed = selected.local || providerFailures.some(failure => failure.provider !== selected.name) ||
    breakerSkips.length > 0;
  const cost = estimateCost(selected, output.usage);
  const totalTokens = output.usage.prompt_tokens + output.usage.completion_tokens;
  const settled = options.noTrace ? true : reservation
    ? settleStreamingBudget(team.id, reservation, cost, totalTokens)
    : db.prepare(`UPDATE teams SET spent_inr = spent_inr + ?, tokens_used = tokens_used + ?
      WHERE id = ? AND spent_inr + ? <= budget_inr AND tokens_used + ? <= token_budget`)
      .run(cost, totalTokens, team.id, cost, totalTokens).changes === 1;
  if (!settled) {
    const current = getTeam.get(team.id);
    const tokenLimit = current && current.tokens_used + totalTokens > current.token_budget;
    trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: selected.name,
      promptTokens: output.usage.prompt_tokens, completionTokens: output.usage.completion_tokens,
      embeddingTokens, costInr: cost + embeddingCost, latencyMs: Date.now() - started,
      cacheHit: false, fallback: fallbackUsed, status: 429, createdAt: now() });
    throw Object.assign(new Error(tokenLimit ? "Team token budget exhausted" : "Team budget exhausted"), {
      status: 429, code: tokenLimit ? "token_budget_exceeded" : "budget_exceeded"
    });
  }
  const result = {
    id: options.completionId || `chatcmpl-${crypto.randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: selected.model,
    choices: [{ index: 0, message: output.message,
      finish_reason: output.finishReason || (output.message.tool_calls ? "tool_calls" : "stop") }],
    usage: { prompt_tokens: output.usage.prompt_tokens, completion_tokens: output.usage.completion_tokens,
      total_tokens: output.usage.prompt_tokens + output.usage.completion_tokens }
  };
  if (cacheable && !options.bypassCache) {
    setCached(team.id, request, query, { result, provider: selected.name, usage: output.usage }, team.policy);
  }
  trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: selected.name,
    promptTokens: output.usage.prompt_tokens, completionTokens: output.usage.completion_tokens,
    embeddingTokens, costInr: cost + embeddingCost, latencyMs: Date.now() - started, cacheHit: false,
    fallback: fallbackUsed, status: 200, createdAt: now() });
  return {
    result,
    provider: selected.name,
    usage: output.usage,
    cacheHit: false,
    latencyMs: Date.now() - started,
    providerElapsedMs,
    streamForwardingMs
  };
}

// Evaluates every prompt version / model combination against a dataset, updating eval_runs on completion.
async function runEvalBackground(runId, dataset, config) {
  try {
    const cases = JSON.parse(dataset.cases);
    const rows = [];
    for (const version of config.prompt_versions || [1, 2]) {
      const prompt = db.prepare("SELECT * FROM prompts WHERE name = ? AND version = ?").get(config.prompt_name, version);
      if (!prompt) continue;
      for (const model of config.models || ["gemini", "groq"]) {
        const scores = [];
        const caseResults = [];
        let latency = 0;
        let cost = 0;
        for (const testCase of cases) {
          const rendered = renderTemplate(prompt.template, testCase.variables);
          const messages = [{ role: "user", content: `${rendered}\n${testCase.input || ""}` }];
          const start = Date.now();
          const pseudoTeam = { id: "eval", policy: "cheapest", blocked_topics: "[]", budget_inr: 1e9 };
          const completion = await runCompletion({ headers: {} }, pseudoTeam,
            { model, messages, temperature: 0 }, { bypassCache: true, noTrace: true });
          latency += Date.now() - start;
          cost += estimateCost(providers.find(p => p.name === completion.provider), completion.usage);
          const output = completion.result.choices[0].message.content || "";
          const passed = testCase.expected
            ? output.toLowerCase().includes(String(testCase.expected).toLowerCase())
            : Boolean(output);
          scores.push(passed);
          const provider = providers.find(p => p.name === completion.provider);
          caseResults.push({
            case_id: testCase.id || null,
            expected: testCase.expected ?? null,
            output,
            passed,
            provider: completion.provider,
            latency_ms: Date.now() - start,
            cost_inr: provider ? estimateCost(provider, completion.usage) : 0
          });
        }
        rows.push({ prompt_version: version, model, accuracy: scores.filter(Boolean).length / Math.max(1, scores.length),
          latency_ms: latency / Math.max(1, scores.length), cost_inr: cost, cases: caseResults });
      }
    }
    db.prepare("UPDATE eval_runs SET results = ?, status = 'completed' WHERE id = ?").run(JSON.stringify(rows), runId);
  } catch (error) {
    db.prepare("UPDATE eval_runs SET status = 'failed', error = ? WHERE id = ?").run(redact(error.message), runId);
  }
}

module.exports = { runCompletion, runEvalBackground };
