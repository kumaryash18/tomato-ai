"use strict";

/**
 * Team provisioning shared by the admin API and the eval-mode bootstrap route.
 */

const crypto = require("node:crypto");
const { db } = require("./db");
const { newApiKey, now } = require("./utils");

function createTeam(name, options = {}) {
  const teamName = typeof name === "string" ? name.trim() : "";
  if (!teamName || teamName.length > 120) {
    throw Object.assign(new Error("Team name must be a non-empty string of at most 120 characters"), { status: 400 });
  }
  const budget = options.budget_inr === undefined ? 1000 : Number(options.budget_inr);
  const tokenBudget = options.token_budget === undefined ? 100000 : Number(options.token_budget);
  const rpm = options.rpm === undefined ? 60 : Number(options.rpm);
  const policy = options.policy || "cheapest";
  const blockedTopics = options.blocked_topics === undefined ? [] : options.blocked_topics;
  if (!Number.isFinite(budget) || budget < 0) {
    throw Object.assign(new Error("budget_inr must be a non-negative number"), { status: 400 });
  }
  if (!Number.isInteger(tokenBudget) || tokenBudget < 0) {
    throw Object.assign(new Error("token_budget must be a non-negative integer"), { status: 400 });
  }
  if (!Number.isInteger(rpm) || rpm < 1) {
    throw Object.assign(new Error("rpm must be a positive integer"), { status: 400 });
  }
  if (!["cheapest", "fastest", "best-quality"].includes(policy)) {
    throw Object.assign(new Error("policy must be cheapest, fastest, or best-quality"), { status: 400 });
  }
  if (!Array.isArray(blockedTopics) || blockedTopics.some(topic => typeof topic !== "string")) {
    throw Object.assign(new Error("blocked_topics must be an array of strings"), { status: 400 });
  }
  const id = crypto.randomUUID();
  const apiKey = newApiKey();
  const keyHash = crypto.createHash("sha256").update(apiKey).digest("hex");
  db.prepare(`INSERT INTO teams (id, name, rpm, budget_inr, token_budget, blocked_topics, policy, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, teamName, rpm,
    budget, tokenBudget, JSON.stringify(blockedTopics),
    policy, now());
  db.prepare("INSERT INTO api_keys (id, key_hash, team_id, label, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), keyHash, id, "default", now());
  return { id, api_key: apiKey };
}

module.exports = { createTeam };
