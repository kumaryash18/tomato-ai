"use strict";

/**
 * In-memory exact + semantic prompt cache.
 * Entries are scoped to a team, model, and request options; semantic lookups use
 * normalized hashed-token vectors and only apply to deterministic (temperature 0) calls.
 */

const crypto = require("node:crypto");
const { CACHE_THRESHOLD, CACHE_TTL_MS, GEMINI_EMBEDDING_MODEL, providers } = require("./config");
const { logProviderEvent, safeProviderError } = require("./privacy");
const { countTokens } = require("./utils");

const cacheEntries = [];

// Hashed bag-of-words embedding used when the Gemini embedding API is unavailable.
function vectorize(text) {
  const terms = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(t => t.length > 1);
  const vector = new Map();
  for (const term of terms) {
    const hash = crypto.createHash("sha1").update(term).digest();
    const index = hash.readUInt16BE(0) % 512;
    vector.set(index, (vector.get(index) || 0) + 1);
  }
  const norm = Math.sqrt(Array.from(vector.values()).reduce((sum, val) => sum + val * val, 0));
  if (norm) for (const [key, val] of vector) vector.set(key, val / norm);
  return vector;
}

// Cosine similarity over either sparse Map vectors or dense embedding arrays.
function similarity(left, right) {
  let score = 0;
  if (Array.isArray(left) && Array.isArray(right)) {
    let leftNorm = 0;
    let rightNorm = 0;
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      score += left[index] * right[index];
      leftNorm += left[index] * left[index];
      rightNorm += right[index] * right[index];
    }
    const denominator = Math.sqrt(leftNorm * rightNorm);
    return denominator ? score / denominator : 0;
  }
  for (const [key, value] of left) score += value * (right.get(key) || 0);
  return score;
}

// Requests Gemini embeddings for semantic matching; returns null on any failure.
async function embedText(text) {
  const provider = providers.find(candidate => candidate.name === "gemini");
  if (!provider.apiKey) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${provider.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(
      GEMINI_EMBEDDING_MODEL
    )}:embedContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": provider.apiKey },
      body: JSON.stringify({
        model: `models/${GEMINI_EMBEDDING_MODEL}`,
        content: { parts: [{ text }] }
      }),
      signal: controller.signal
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(result.error && result.error.message || `Embedding API returned HTTP ${response.status}`), {
        status: response.status
      });
    }
    const values = result.embedding && result.embedding.values;
    if (!Array.isArray(values) || !values.length || values.some(value => !Number.isFinite(value))) {
      throw new Error("Embedding API returned an invalid vector");
    }
    return {
      vector: values,
      tokens: Number(result.usageMetadata && result.usageMetadata.promptTokenCount) || countTokens(text)
    };
  } catch (error) {
    logProviderEvent("semantic_cache_embedding_failed", {
      provider: "gemini",
      http_status: error.status || null,
      message: safeProviderError(error, provider)
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// Hash of the request parameters that affect cacheability (excluding prompt content).
function cacheOptionsKey(request, policy) {
  const options = {
    policy,
    model: request.model === "auto" ? "auto" : request.model,
    temperature: request.temperature ?? 0,
    max_tokens: request.max_tokens ?? null,
    top_p: request.top_p ?? null,
    stop: request.stop ?? null,
    presence_penalty: request.presence_penalty ?? null,
    frequency_penalty: request.frequency_penalty ?? null,
    seed: request.seed ?? null,
    n: request.n ?? 1
  };
  return crypto.createHash("sha256").update(JSON.stringify(options)).digest("hex");
}

function makeCacheKey(teamId, request, policy) {
  const normalized = {
    teamId,
    messages: request.messages,
    tools: request.tools || null,
    schema: request.response_format || null,
    options: cacheOptionsKey(request, policy)
  };
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

// Removes expired entries in place and returns the first exact or similar match.
function getCached(teamId, request, query, policy) {
  const exactKey = makeCacheKey(teamId, request, policy);
  const optionsKey = cacheOptionsKey(request, policy);
  const currentTime = Date.now();
  for (let i = cacheEntries.length - 1; i >= 0; i--) {
    const entry = cacheEntries[i];
    if (entry.expiresAt <= currentTime) {
      cacheEntries.splice(i, 1);
      continue;
    }
    if (entry.teamId !== teamId || entry.model !== (request.model === "auto" ? "auto" : request.model) ||
      entry.optionsKey !== optionsKey) continue;
    if (entry.key === exactKey || (query && entry.vector && request.temperature === 0 && !request.tools && !request.response_format &&
      similarity(entry.vector, query) >= CACHE_THRESHOLD)) {
      return entry.value;
    }
  }
  return null;
}

function setCached(teamId, request, query, value, policy) {
  cacheEntries.push({
    teamId,
    model: request.model === "auto" ? "auto" : request.model,
    optionsKey: cacheOptionsKey(request, policy),
    key: makeCacheKey(teamId, request, policy),
    vector: query,
    value,
    expiresAt: Date.now() + CACHE_TTL_MS
  });
  while (cacheEntries.length > 5000) cacheEntries.shift();
}

module.exports = {
  vectorize,
  similarity,
  embedText,
  getCached,
  setCached,
  getCacheEntryCount: () => cacheEntries.length
};
