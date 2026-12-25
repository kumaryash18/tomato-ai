"use strict";

/**
 * Admin team provisioning, API key management, and provider catalog endpoints.
 */

const crypto = require("node:crypto");
const { providers } = require("../../config");
const { db, getTeam } = require("../../db");
const { newApiKey, now, paginationMeta, paginationParams } = require("../../utils");
const { createTeam } = require("../../teams");

const TEAM_COLUMNS = `id, name, rpm, budget_inr, spent_inr, token_budget, tokens_used,
  blocked_topics, policy, shadow_enabled, shadow_sample_rate, shadow_candidate,
  shadow_budget_inr, shadow_spent_inr, ab_enabled, ab_b_policy, ab_split, created_at`;

module.exports = async function teamRoutes(app) {
  app.get("/api/teams", async request => {
    const paging = paginationParams(request.query, 10, 100, 100);
    const total = db.prepare("SELECT COUNT(*) AS count FROM teams").get().count;
    const rows = paging.paged
      ? db.prepare(`SELECT ${TEAM_COLUMNS} FROM teams ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .all(paging.pageSize, paging.offset)
      : db.prepare(`SELECT ${TEAM_COLUMNS} FROM teams ORDER BY created_at DESC`).all();
    return {
      teams: rows.map(t => ({ ...t, blocked_topics: JSON.parse(t.blocked_topics) })),
      ...paginationMeta(total, paging.paged ? paging.page : 1, paging.paged ? paging.pageSize : paging.limit)
    };
  });

  app.post("/api/teams", async (request, reply) => {
    const body = request.body;
    const created = createTeam(body.name || "team", body);
    return reply.code(201).send(created);
  });

  app.patch("/api/teams/:teamId", async (request, reply) => {
    const { teamId } = request.params;
    const body = request.body;
    const existing = getTeam.get(teamId);
    if (!existing) return reply.code(404).send({ error: "Team not found" });
    const rpm = body.rpm === undefined ? existing.rpm : Number(body.rpm);
    const budget = body.budget_inr === undefined ? existing.budget_inr : Number(body.budget_inr);
    const tokenBudget = body.token_budget === undefined ? existing.token_budget : Number(body.token_budget);
    const policy = body.policy === undefined ? existing.policy : body.policy;
    const blockedTopics = body.blocked_topics === undefined ? JSON.parse(existing.blocked_topics) : body.blocked_topics;
    const shadowEnabled = body.shadow_enabled === undefined ? Boolean(existing.shadow_enabled) : body.shadow_enabled;
    const shadowSampleRate = body.shadow_sample_rate === undefined
      ? existing.shadow_sample_rate : Number(body.shadow_sample_rate);
    const shadowCandidate = body.shadow_candidate === undefined ? existing.shadow_candidate : body.shadow_candidate;
    const shadowBudget = body.shadow_budget_inr === undefined
      ? existing.shadow_budget_inr : Number(body.shadow_budget_inr);
    const abEnabled = body.ab_enabled === undefined ? Boolean(existing.ab_enabled) : body.ab_enabled;
    const abBPolicy = body.ab_b_policy === undefined ? existing.ab_b_policy : body.ab_b_policy;
    const abSplit = body.ab_split === undefined ? existing.ab_split : Number(body.ab_split);
    if (!Number.isInteger(rpm) || rpm < 1) return reply.code(400).send({ error: "rpm must be a positive integer" });
    if (!Number.isFinite(budget) || budget < 0) {
      return reply.code(400).send({ error: "budget_inr must be a non-negative number" });
    }
    if (!Number.isInteger(tokenBudget) || tokenBudget < 0) {
      return reply.code(400).send({ error: "token_budget must be a non-negative integer" });
    }
    if (!Array.isArray(blockedTopics) || blockedTopics.some(topic => typeof topic !== "string")) {
      return reply.code(400).send({ error: "blocked_topics must be an array of strings" });
    }
    if (!["cheapest", "fastest", "best-quality"].includes(policy)) {
      return reply.code(400).send({ error: "policy must be cheapest, fastest, or best-quality" });
    }
    if (typeof shadowEnabled !== "boolean") {
      return reply.code(400).send({ error: "shadow_enabled must be a boolean" });
    }
    if (!Number.isFinite(shadowSampleRate) || shadowSampleRate < 0 || shadowSampleRate > 1) {
      return reply.code(400).send({ error: "shadow_sample_rate must be between 0 and 1" });
    }
    if (typeof shadowCandidate !== "string") {
      return reply.code(400).send({ error: "shadow_candidate must be a provider name" });
    }
    if (!Number.isFinite(shadowBudget) || shadowBudget < 0) {
      return reply.code(400).send({ error: "shadow_budget_inr must be a non-negative number" });
    }
    if (typeof abEnabled !== "boolean") {
      return reply.code(400).send({ error: "ab_enabled must be a boolean" });
    }
    if (!["cheapest", "fastest", "best-quality"].includes(abBPolicy)) {
      return reply.code(400).send({ error: "ab_b_policy must be cheapest, fastest, or best-quality" });
    }
    if (!Number.isFinite(abSplit) || abSplit < 0 || abSplit > 1) {
      return reply.code(400).send({ error: "ab_split must be between 0 and 1" });
    }
    const configuredCandidate = providers.find(provider =>
      provider.name === shadowCandidate && !provider.local && provider.apiKey);
    if (shadowEnabled && (!configuredCandidate || shadowSampleRate <= 0 || shadowBudget <= 0)) {
      return reply.code(400).send({
        error: "Enabled shadow traffic requires a configured external candidate, a positive sample rate, and a positive spend cap"
      });
    }
    const updated = {
      rpm,
      budget,
      tokenBudget,
      policy,
      topics: JSON.stringify(blockedTopics),
      shadowEnabled: shadowEnabled ? 1 : 0,
      shadowSampleRate,
      shadowCandidate,
      shadowBudget,
      abEnabled: abEnabled ? 1 : 0,
      abBPolicy,
      abSplit
    };
    db.prepare(`UPDATE teams SET rpm = ?, budget_inr = ?, token_budget = ?, policy = ?, blocked_topics = ?,
      shadow_enabled = ?, shadow_sample_rate = ?, shadow_candidate = ?, shadow_budget_inr = ?,
      ab_enabled = ?, ab_b_policy = ?, ab_split = ? WHERE id = ?`)
      .run(updated.rpm, updated.budget, updated.tokenBudget, updated.policy, updated.topics,
        updated.shadowEnabled, updated.shadowSampleRate, updated.shadowCandidate, updated.shadowBudget,
        updated.abEnabled, updated.abBPolicy, updated.abSplit, teamId);
    return {
      id: teamId,
      ...updated,
      ab_enabled: Boolean(updated.abEnabled),
      ab_b_policy: updated.abBPolicy,
      ab_split: updated.abSplit,
      shadow_enabled: Boolean(updated.shadowEnabled),
      shadow_sample_rate: updated.shadowSampleRate,
      shadow_candidate: updated.shadowCandidate,
      shadow_budget_inr: updated.shadowBudget,
      blocked_topics: JSON.parse(updated.topics)
    };
  });

  app.get("/api/teams/:teamId/keys", async (request, reply) => {
    if (!getTeam.get(request.params.teamId)) return reply.code(404).send({ error: "Team not found" });
    return { keys: db.prepare(
      "SELECT id, label, created_at FROM api_keys WHERE team_id = ? ORDER BY created_at ASC"
    ).all(request.params.teamId) };
  });

  app.post("/api/teams/:teamId/keys", async (request, reply) => {
    const { teamId } = request.params;
    if (!getTeam.get(teamId)) return reply.code(404).send({ error: "Team not found" });
    const body = request.body;
    const label = typeof body.label === "string" ? body.label.trim() : "additional";
    if (!label || label.length > 120) return reply.code(400).send({ error: "Key label must be 1 to 120 characters" });
    const apiKey = newApiKey();
    db.prepare("INSERT INTO api_keys (id, key_hash, team_id, label, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(crypto.randomUUID(), crypto.createHash("sha256").update(apiKey).digest("hex"), teamId, label, now());
    return reply.code(201).send({ api_key: apiKey, label });
  });

  app.delete("/api/teams/:teamId/keys/:keyId", async (request, reply) => {
    const { teamId, keyId } = request.params;
    const keys = db.prepare("SELECT id FROM api_keys WHERE team_id = ? ORDER BY created_at ASC").all(teamId);
    if (!getTeam.get(teamId)) return reply.code(404).send({ error: "Team not found" });
    if (!keys.some(key => key.id === keyId)) return reply.code(404).send({ error: "API key not found" });
    if (keys.length <= 1) return reply.code(409).send({ error: "A team must retain at least one API key" });
    db.prepare("DELETE FROM api_keys WHERE id = ? AND team_id = ?").run(keyId, teamId);
    return { revoked: true };
  });

  app.get("/api/providers", async () => ({
    providers: providers.filter(p => p.name !== "local-safe")
      .map(({ name, model, cost, quality, local, apiKey }) => ({
        name, model, cost_per_1k_tokens_inr: cost, quality, configured: Boolean(local || apiKey)
      }))
  }));
};
