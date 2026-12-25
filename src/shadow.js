"use strict";

/**
 * Opt-in shadow traffic: runs the same redacted prompt against a candidate
 * provider asynchronously, compares outputs, and enforces queue/cost caps.
 */

const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { providers } = require("./config");
const { db, getTeam } = require("./db");
const { cleanMessages, redact, safeProviderError } = require("./privacy");
const { countTokens, estimateCost, messageText, now } = require("./utils");
const { callProvider } = require("./provider-client");

const SHADOW_QUEUE_CAPACITY = 200;
const SHADOW_CONCURRENCY = 2;
const SHADOW_QUEUE_MAX_BYTES = 16 * 1024 * 1024;
const shadowQueue = [];
let shadowActive = 0;
let shadowQueueBytes = 0;

function shadowOutput(message) {
  if (typeof message.content === "string" && message.content) return redact(message.content).slice(0, 4000);
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    return redact(JSON.stringify(message.tool_calls)).slice(0, 4000);
  }
  return "";
}

function shadowRecord(job, values) {
  db.prepare(`INSERT INTO shadow_comparisons (
    id, request_id, team_id, primary_provider, candidate_provider, status,
    primary_output, candidate_output, output_changed, primary_latency_ms,
    candidate_latency_ms, primary_cost_inr, candidate_tokens, candidate_cost_inr, error, created_at, completed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(job.id, job.requestId, job.teamId, job.primaryProvider, job.candidateProvider,
      values.status, values.primaryOutput || null, values.candidateOutput || null,
      values.outputChanged === undefined ? null : values.outputChanged ? 1 : 0,
      values.primaryLatencyMs || 0, values.candidateLatencyMs || 0, job.primaryCostInr,
      values.candidateTokens || 0,
      values.candidateCostInr || 0, values.error || null, job.createdAt, values.completedAt || null);
}

function shadowUpdate(job, values) {
  db.prepare(`UPDATE shadow_comparisons SET status = ?,
    primary_output = COALESCE(?, primary_output), candidate_output = COALESCE(?, candidate_output),
    output_changed = COALESCE(?, output_changed), primary_latency_ms = COALESCE(?, primary_latency_ms),
    candidate_latency_ms = COALESCE(?, candidate_latency_ms),
    candidate_tokens = COALESCE(?, candidate_tokens),
    candidate_cost_inr = COALESCE(?, candidate_cost_inr), error = COALESCE(?, error),
    completed_at = COALESCE(?, completed_at)
    WHERE id = ?`)
    .run(values.status, values.primaryOutput || null, values.candidateOutput || null,
      values.outputChanged === undefined ? null : values.outputChanged ? 1 : 0,
      values.primaryLatencyMs === undefined ? null : values.primaryLatencyMs,
      values.candidateLatencyMs === undefined ? null : values.candidateLatencyMs,
      values.candidateTokens === undefined ? null : values.candidateTokens,
      values.candidateCostInr === undefined ? null : values.candidateCostInr,
      values.error || null, values.completedAt || null, job.id);
}

// Samples eligible completions, or records a "dropped" comparison when capped.
function queueShadowComparison(team, body, completion) {
  if (!team.shadow_enabled || team.shadow_sample_rate <= 0 || completion.cacheHit) return;
  const candidate = providers.find(provider => provider.name === team.shadow_candidate && !provider.local);
  if (!candidate || !candidate.apiKey || candidate.name === completion.provider) return;
  if (Math.random() >= team.shadow_sample_rate) return;

  const job = {
    id: crypto.randomUUID(),
    requestId: completion.result.id,
    teamId: team.id,
    primaryProvider: completion.provider,
    candidateProvider: candidate.name,
    createdAt: now(),
    primaryOutput: shadowOutput(completion.result.choices[0].message),
    primaryLatencyMs: completion.latencyMs,
    primaryCostInr: estimateCost(providers.find(provider => provider.name === completion.provider), completion.usage),
    body: {
      model: candidate.model,
      messages: cleanMessages(body.messages),
      temperature: body.temperature,
      max_tokens: Math.min(Number(body.max_tokens) || 1024, 512),
      response_format: body.response_format
    }
  };
  job.queueBytes = Buffer.byteLength(JSON.stringify({ body: job.body, primaryOutput: job.primaryOutput }));
  if (shadowQueue.length >= SHADOW_QUEUE_CAPACITY ||
    job.queueBytes > SHADOW_QUEUE_MAX_BYTES ||
    shadowQueueBytes + job.queueBytes > SHADOW_QUEUE_MAX_BYTES) {
    setImmediate(() => {
      try {
        shadowRecord(job, {
          status: "dropped",
          primaryOutput: job.primaryOutput,
          primaryLatencyMs: job.primaryLatencyMs,
          error: "Shadow queue capacity or memory limit reached",
          completedAt: now()
        });
      } catch (error) {
        console.error(`${now()} shadow comparison persistence failed: ${redact(error.message)}`);
      }
    });
    return;
  }
  shadowQueue.push(job);
  shadowQueueBytes += job.queueBytes;
  setImmediate(pumpShadowQueue);
}

function pumpShadowQueue() {
  while (shadowActive < SHADOW_CONCURRENCY && shadowQueue.length) {
    const job = shadowQueue.shift();
    shadowQueueBytes -= job.queueBytes;
    shadowActive++;
    processShadowComparison(job).catch(error => {
      console.error(`${now()} shadow comparison failed: ${redact(error.message)}`);
    }).finally(() => {
      shadowActive--;
      setImmediate(pumpShadowQueue);
    });
  }
}

async function processShadowComparison(job) {
  let reservedCost = 0;
  let reservationMade = false;
  let provider = providers.find(item => item.name === job.candidateProvider);
  try {
    shadowRecord(job, {
      status: "queued",
      primaryOutput: job.primaryOutput,
      primaryLatencyMs: job.primaryLatencyMs
    });
    const team = getTeam.get(job.teamId);
    if (!team || !team.shadow_enabled || team.shadow_candidate !== job.candidateProvider) {
      shadowUpdate(job, { status: "skipped_disabled", completedAt: now() });
      return;
    }
    if (!provider || provider.local || !provider.apiKey) {
      shadowUpdate(job, {
        status: "failed",
        error: "Candidate provider is not configured",
        completedAt: now()
      });
      return;
    }
    const prompt = messageText(job.body.messages);
    const estimatedPromptTokens = Math.max(countTokens(prompt), Math.ceil(prompt.length / 2) + 32);
    const reservedTokens = estimatedPromptTokens + job.body.max_tokens;
    reservedCost = reservedTokens * provider.cost / 1000;
    const reservation = db.prepare(`UPDATE teams SET shadow_spent_inr = shadow_spent_inr + ?
      WHERE id = ? AND shadow_enabled = 1 AND shadow_candidate = ? AND shadow_budget_inr > 0
      AND shadow_spent_inr + ? <= shadow_budget_inr`)
      .run(reservedCost, job.teamId, job.candidateProvider, reservedCost);
    if (reservation.changes !== 1) {
      shadowUpdate(job, {
        status: "skipped_budget",
        error: "Shadow spend cap reached or disabled",
        completedAt: now()
      });
      return;
    }
    reservationMade = true;
    shadowUpdate(job, { status: "running" });
    const started = performance.now();
    const result = await callProvider(provider, job.body, false);
    const candidateLatencyMs = Math.round(performance.now() - started);
    const candidateOutput = shadowOutput(result.message);
    const candidateCost = estimateCost(provider, result.usage);
    db.prepare("UPDATE teams SET shadow_spent_inr = shadow_spent_inr - ? + ? WHERE id = ?")
      .run(reservedCost, candidateCost, job.teamId);
    reservationMade = false;
    const normalize = value => value.trim().replace(/\s+/g, " ").toLowerCase();
    shadowUpdate(job, {
      status: "completed",
      candidateOutput,
      outputChanged: normalize(job.primaryOutput) !== normalize(candidateOutput),
      candidateLatencyMs,
      candidateTokens: result.usage.prompt_tokens + result.usage.completion_tokens,
      candidateCostInr: candidateCost,
      completedAt: now()
    });
  } catch (error) {
    if (reservationMade) {
      db.prepare("UPDATE teams SET shadow_spent_inr = shadow_spent_inr - ? WHERE id = ?")
        .run(reservedCost, job.teamId);
    }
    const safeMessage = safeProviderError(error, provider);
    try {
      shadowUpdate(job, { status: "failed", error: safeMessage, completedAt: now() });
    } catch (persistError) {
      console.error(`${now()} shadow failure record persistence failed: ${redact(persistError.message)}`);
    }
  }
}

function shadowQueueState() {
  return {
    pending: shadowQueue.length,
    running: shadowActive,
    capacity: SHADOW_QUEUE_CAPACITY,
    pending_bytes: shadowQueueBytes,
    max_bytes: SHADOW_QUEUE_MAX_BYTES
  };
}

module.exports = { queueShadowComparison, shadowQueueState };
