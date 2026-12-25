"use strict";

/**
 * Runtime configuration derived from environment variables.
 * All numeric settings are validated once at startup so bad values fail fast.
 */

const fs = require("node:fs");
const path = require("node:path");

function numericEnv(name, fallback, minimum, maximum = Infinity, integer = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${integer ? "an integer" : "a number"} between ${minimum} and ${maximum}`);
  }
  return value;
}

const PORT = numericEnv("PORT", 8080, 0, 65535, true);
const DATA_DIR = path.resolve(process.env.TOMATO_DATA_DIR || "./data");
const EVAL_MODE = process.env.TOMATO_EVAL_MODE === "true";
const ADMIN_TOKEN = process.env.TOMATO_ADMIN_TOKEN || "";
const CACHE_THRESHOLD = numericEnv("TOMATO_CACHE_THRESHOLD", 0.92, 0, 1);
const CACHE_TTL_MS = numericEnv("TOMATO_CACHE_TTL_SECONDS", 300, 1) * 1000;
const SHADOW_QUEUE_CAPACITY = numericEnv("TOMATO_SHADOW_QUEUE_CAPACITY", 200, 1, 10000, true);
const SHADOW_CONCURRENCY = numericEnv("TOMATO_SHADOW_CONCURRENCY", 2, 1, 32, true);
const SHADOW_QUEUE_MAX_BYTES = numericEnv("TOMATO_SHADOW_QUEUE_MAX_BYTES", 16 * 1024 * 1024, 1024);
const GEMINI_EMBEDDING_MODEL = process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001";
const GEMINI_EMBEDDING_COST = numericEnv("GEMINI_EMBEDDING_COST_PER_1K_TOKENS_INR", 0.02, 0);
const MAX_BODY_BYTES = 2 * 1024 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });

// Provider catalog: external backends first, followed by deterministic local fallbacks.
const providers = [
  {
    name: "gemini",
    kind: "gemini",
    baseUrl: process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta",
    apiKey: process.env.GEMINI_API_KEY || "",
    model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    cost: numericEnv("GEMINI_COST_PER_1K_TOKENS_INR", 0.1, 0),
    quality: 0.93
  },
  {
    name: "groq",
    baseUrl: process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1",
    apiKey: process.env.GROQ_API_KEY || "",
    model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
    cost: numericEnv("GROQ_COST_PER_1K_TOKENS_INR", 0.08, 0),
    quality: 0.83
  },
  { name: "local", baseUrl: "", apiKey: "", model: "tomato-local", cost: 0.01, quality: 0.4, local: true },
  { name: "local-safe", baseUrl: "", apiKey: "", model: "tomato-local-safe", cost: 0.01, quality: 0.3, local: true }
];

// Chaos injection is allowed against every provider except the safety fallback.
const chaosProviderNames = new Set(providers.filter(provider => provider.name !== "local-safe").map(provider => provider.name));

module.exports = {
  numericEnv,
  PORT,
  DATA_DIR,
  EVAL_MODE,
  ADMIN_TOKEN,
  CACHE_THRESHOLD,
  CACHE_TTL_MS,
  SHADOW_QUEUE_CAPACITY,
  SHADOW_CONCURRENCY,
  SHADOW_QUEUE_MAX_BYTES,
  GEMINI_EMBEDDING_MODEL,
  GEMINI_EMBEDDING_COST,
  MAX_BODY_BYTES,
  providers,
  chaosProviderNames
};
