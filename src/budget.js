"use strict";

/**
 * API key authentication, per-team rate limiting, and streaming budget reservations.
 * Reservations are charged up front at the highest candidate provider rate and
 * later settled (or released) once the real provider and token usage are known.
 */

const crypto = require("node:crypto");
const { db, getTeam, teamForKey } = require("./db");
const { cleanMessages } = require("./privacy");
const { countTokens, messageText } = require("./utils");
const { routeProviders } = require("./provider-router");

const counters = new Map();

function authenticate(req) {
  const authorization = req.headers.authorization || "";
  const key = authorization.match(/^Bearer\s+(.+)$/i);
  if (!key) return null;
  const hash = crypto.createHash("sha256").update(key[1]).digest("hex");
  const team = teamForKey.get(hash);
  return team ? { ...team, keyHash: hash } : null;
}

// Sliding 60-second window keyed by API key hash.
function rpmAllowed(team) {
  const key = team.keyHash || team.id;
  const time = Date.now();
  const windowStart = time - 60000;
  const recent = (counters.get(key) || []).filter(ts => ts > windowStart);
  if (recent.length >= team.rpm) return false;
  recent.push(time);
  counters.set(key, recent);
  return true;
}

function reserveStreamingBudget(team, request, explicitMaxTokens = true, policy = team.policy) {
  const prompt = messageText(cleanMessages(request.messages || []));
  const estimatedPromptTokens = Math.max(countTokens(prompt), Math.ceil(prompt.length / 2) + 32);
  const candidates = routeProviders(policy, request.model);
  const highestRate = Math.max(...candidates.map(provider => provider.cost));
  const current = getTeam.get(team.id);
  if (!current) throw Object.assign(new Error("Team not found"), { status: 401, code: "invalid_team" });
  const tokenCapacity = current.token_budget - current.tokens_used - estimatedPromptTokens;
  const spendCapacity = highestRate > 0
    ? Math.floor((current.budget_inr - current.spent_inr) * 1000 / highestRate) - estimatedPromptTokens
    : Infinity;
  const outputCapacity = Math.floor(Math.min(tokenCapacity, spendCapacity));
  if (outputCapacity < 1 || (explicitMaxTokens && request.max_tokens > outputCapacity)) {
    const tokenLimit = tokenCapacity < 1 || (explicitMaxTokens && request.max_tokens > tokenCapacity);
    throw Object.assign(new Error(tokenLimit ? "Team token budget cannot cover the request reservation" :
      "Team budget cannot cover the request reservation"), {
      status: 429, code: tokenLimit ? "token_budget_exceeded" : "budget_exceeded"
    });
  }
  if (!explicitMaxTokens) request.max_tokens = Math.min(request.max_tokens, outputCapacity);
  const reservedTokens = estimatedPromptTokens + request.max_tokens;
  const reservedCost = reservedTokens * highestRate / 1000;
  const update = db.prepare(`UPDATE teams SET spent_inr = spent_inr + ?, tokens_used = tokens_used + ?
    WHERE id = ? AND spent_inr + ? <= budget_inr AND tokens_used + ? <= token_budget`)
    .run(reservedCost, reservedTokens, team.id, reservedCost, reservedTokens);
  if (update.changes !== 1) {
    const current = getTeam.get(team.id);
    const tokenLimit = current && current.tokens_used + reservedTokens > current.token_budget;
    throw Object.assign(new Error(tokenLimit ? "Team token budget cannot cover the stream reservation" :
      "Team budget cannot cover the stream reservation"), {
      status: 429, code: tokenLimit ? "token_budget_exceeded" : "budget_exceeded"
    });
  }
  return { reservedCost, reservedTokens, settled: false, released: false };
}

function releaseStreamingBudget(teamId, reservation) {
  if (!reservation || reservation.settled || reservation.released) return;
  db.prepare("UPDATE teams SET spent_inr = spent_inr - ?, tokens_used = tokens_used - ? WHERE id = ?")
    .run(reservation.reservedCost, reservation.reservedTokens, teamId);
  reservation.released = true;
}

function settleStreamingBudget(teamId, reservation, cost, tokens) {
  const costDelta = cost - reservation.reservedCost;
  const tokenDelta = tokens - reservation.reservedTokens;
  const update = db.prepare(`UPDATE teams SET spent_inr = spent_inr + ?, tokens_used = tokens_used + ?
    WHERE id = ? AND spent_inr + ? <= budget_inr AND tokens_used + ? <= token_budget`)
    .run(costDelta, tokenDelta, teamId, costDelta, tokenDelta);
  if (update.changes === 1) {
    reservation.settled = true;
    return true;
  }
  releaseStreamingBudget(teamId, reservation);
  return false;
}

module.exports = { authenticate, rpmAllowed, reserveStreamingBudget, releaseStreamingBudget, settleStreamingBudget };
