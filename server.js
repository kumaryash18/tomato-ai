const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Worker } = require("node:worker_threads");
const { performance } = require("node:perf_hooks");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");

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

const db = new DatabaseSync(path.join(DATA_DIR, "tomato.sqlite"));
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const schemaValidators = new Map();
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, rpm INTEGER NOT NULL DEFAULT 60,
    budget_inr REAL NOT NULL DEFAULT 1000, spent_inr REAL NOT NULL DEFAULT 0,
    token_budget INTEGER NOT NULL DEFAULT 100000, tokens_used INTEGER NOT NULL DEFAULT 0,
    blocked_topics TEXT NOT NULL DEFAULT '[]', policy TEXT NOT NULL DEFAULT 'cheapest',
    shadow_enabled INTEGER NOT NULL DEFAULT 0, shadow_sample_rate REAL NOT NULL DEFAULT 0,
    shadow_candidate TEXT NOT NULL DEFAULT '', shadow_budget_inr REAL NOT NULL DEFAULT 0,
    shadow_spent_inr REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT NOT NULL UNIQUE, key_hash TEXT PRIMARY KEY, team_id TEXT NOT NULL, label TEXT NOT NULL,
    created_at TEXT NOT NULL, FOREIGN KEY(team_id) REFERENCES teams(id)
  );
  CREATE TABLE IF NOT EXISTS prompts (
    name TEXT NOT NULL, version INTEGER NOT NULL, template TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
    PRIMARY KEY(name, version)
  );
  CREATE TABLE IF NOT EXISTS eval_datasets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, cases TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS eval_runs (
    id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL, results TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed', error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS traces (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL, route TEXT, provider TEXT,
    prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL,
    embedding_tokens INTEGER NOT NULL DEFAULT 0,
    cost_inr REAL NOT NULL, latency_ms INTEGER NOT NULL, cache_hit INTEGER NOT NULL,
    fallback INTEGER NOT NULL, status INTEGER NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(team_id) REFERENCES teams(id)
  );
  CREATE TABLE IF NOT EXISTS shadow_comparisons (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, team_id TEXT NOT NULL,
    primary_provider TEXT NOT NULL, candidate_provider TEXT NOT NULL,
    status TEXT NOT NULL, primary_output TEXT, candidate_output TEXT,
    output_changed INTEGER, primary_latency_ms INTEGER NOT NULL DEFAULT 0,
    candidate_latency_ms INTEGER NOT NULL DEFAULT 0, primary_cost_inr REAL NOT NULL DEFAULT 0,
    candidate_tokens INTEGER NOT NULL DEFAULT 0,
    candidate_cost_inr REAL NOT NULL DEFAULT 0, error TEXT,
    created_at TEXT NOT NULL, completed_at TEXT,
    FOREIGN KEY(team_id) REFERENCES teams(id)
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, amount_inr REAL NOT NULL,
    refundable INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO orders (id, status, amount_inr, refundable)
    VALUES ('ORD-1001', 'delivered', 1299, 1), ('ORD-1002', 'shipped', 899, 0);
`);
const apiKeyColumns = new Set(db.prepare("PRAGMA table_info(api_keys)").all().map(column => column.name));
if (!apiKeyColumns.has("id")) {
  db.exec("ALTER TABLE api_keys ADD COLUMN id TEXT");
  const keysWithoutId = db.prepare("SELECT key_hash FROM api_keys WHERE id IS NULL").all();
  const updateKeyId = db.prepare("UPDATE api_keys SET id = ? WHERE key_hash = ?");
  for (const key of keysWithoutId) updateKeyId.run(crypto.randomUUID(), key.key_hash);
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS api_keys_id_idx ON api_keys(id)");
const traceColumns = new Set(db.prepare("PRAGMA table_info(traces)").all().map(column => column.name));
if (!traceColumns.has("embedding_tokens")) db.exec("ALTER TABLE traces ADD COLUMN embedding_tokens INTEGER NOT NULL DEFAULT 0");
const teamColumns = new Set(db.prepare("PRAGMA table_info(teams)").all().map(column => column.name));
if (!teamColumns.has("token_budget")) db.exec("ALTER TABLE teams ADD COLUMN token_budget INTEGER NOT NULL DEFAULT 100000");
if (!teamColumns.has("tokens_used")) db.exec("ALTER TABLE teams ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_enabled")) db.exec("ALTER TABLE teams ADD COLUMN shadow_enabled INTEGER NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_sample_rate")) db.exec("ALTER TABLE teams ADD COLUMN shadow_sample_rate REAL NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_candidate")) db.exec("ALTER TABLE teams ADD COLUMN shadow_candidate TEXT NOT NULL DEFAULT ''");
if (!teamColumns.has("shadow_budget_inr")) db.exec("ALTER TABLE teams ADD COLUMN shadow_budget_inr REAL NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_spent_inr")) db.exec("ALTER TABLE teams ADD COLUMN shadow_spent_inr REAL NOT NULL DEFAULT 0");
const shadowColumns = new Set(db.prepare("PRAGMA table_info(shadow_comparisons)").all().map(column => column.name));
if (!shadowColumns.has("primary_cost_inr")) db.exec("ALTER TABLE shadow_comparisons ADD COLUMN primary_cost_inr REAL NOT NULL DEFAULT 0");
const evalColumns = new Set(db.prepare("PRAGMA table_info(eval_runs)").all().map(column => column.name));
if (!evalColumns.has("status")) db.exec("ALTER TABLE eval_runs ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'");
if (!evalColumns.has("error")) db.exec("ALTER TABLE eval_runs ADD COLUMN error TEXT");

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
const chaosProviderNames = new Set(providers.filter(provider => provider.name !== "local-safe").map(provider => provider.name));

const counters = new Map();
const breakers = new Map(providers.map(p => [p.name, { failures: 0, openUntil: 0, halfOpen: false }]));
const cacheEntries = [];
const traceQueue = [];
const shadowQueue = [];
let shadowActive = 0;
let shadowQueueBytes = 0;
let drainingTraces = false;
let traceWorker = null;
let gatewayUrl = "";

const insertTrace = db.prepare(`
  INSERT INTO traces (id, team_id, route, provider, prompt_tokens, completion_tokens, embedding_tokens,
    cost_inr, latency_ms, cache_hit, fallback, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const getTeam = db.prepare("SELECT * FROM teams WHERE id = ?");
const teamForKey = db.prepare(`
  SELECT teams.* FROM api_keys JOIN teams ON teams.id = api_keys.team_id
  WHERE api_keys.key_hash = ?
`);

function now() {
  return new Date().toISOString();
}

function safeProviderError(error, provider) {
  let message = redact(error && error.message || "Unknown provider error");
  for (const configuredProvider of providers) {
    if (configuredProvider.apiKey) message = message.split(configuredProvider.apiKey).join("[REDACTED_SECRET]");
  }
  if (provider && provider.apiKey) message = message.split(provider.apiKey).join("[REDACTED_SECRET]");
  return message.slice(0, 1000);
}

function logProviderEvent(event, details) {
  console.warn(JSON.stringify({ timestamp: now(), event, ...details }));
}

function sendJson(res, status, value) {
  if (res.headersSent) return;
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => {
      data += chunk;
      if (Buffer.byteLength(data) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body exceeds 2 MB"), { status: 413 }));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function redact(value) {
  return String(value)
    .replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi, "[REDACTED_PAN]")
    .replace(/\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g, "[REDACTED_AADHAAR]")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/(?<!\d)(?:\+?91[\s.-]?)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g, "[REDACTED_PHONE]");
}

function cleanMessages(messages) {
  return messages.map(message => {
    const copy = { ...message };
    if (typeof copy.content === "string") copy.content = redact(copy.content);
    else if (Array.isArray(copy.content)) {
      copy.content = copy.content.map(part => part && typeof part.text === "string"
        ? { ...part, text: redact(part.text) } : part);
    }
    if (typeof copy.name === "string") copy.name = redact(copy.name);
    if (Array.isArray(copy.tool_calls)) copy.tool_calls = redactStrings(copy.tool_calls);
    return copy;
  });
}

function redactStrings(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactStrings);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactStrings(child)]));
  }
  return value;
}

function countTokens(text) {
  return Math.max(1, Math.ceil(String(text || "").length / 4));
}

function messageText(messages) {
  return messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content || "")).join("\n");
}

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

function localCompletion(request) {
  const userMessage = [...request.messages].reverse().find(m => m.role === "user");
  const prompt = String(userMessage && userMessage.content || "");
  if (request.tools && request.tools.length && /\b(refund|return|order)\b/i.test(prompt)) {
    const orderId = (prompt.match(/\bORD-\d+\b/i) || prompt.match(/\b[A-Z0-9]{4,}\b/i) || ["ORD-1001"])[0];
    const tool = request.tools.find(t => t.function && /order/i.test(t.function.name));
    if (tool) {
      return {
        message: {
          role: "assistant", content: null,
          tool_calls: [{
            id: `call_${crypto.randomBytes(5).toString("hex")}`, type: "function",
            function: { name: tool.function.name, arguments: JSON.stringify({ order_id: orderId }) }
          }]
        },
        usage: { prompt_tokens: countTokens(messageText(request.messages)), completion_tokens: 10 }
      };
    }
  }
  const schema = request.response_format && request.response_format.type === "json_schema"
    ? request.response_format.json_schema && request.response_format.json_schema.schema
    : null;
  if (schema && schema.type === "object") {
    const object = {};
    for (const [key, property] of Object.entries(schema.properties || {})) {
      if (property.type === "string") object[key] = "";
      else if (property.type === "boolean") object[key] = false;
      else if (property.type === "integer" || property.type === "number") object[key] = 0;
      else if (property.type === "array") object[key] = [];
      else if (property.type === "object") object[key] = {};
    }
    const content = JSON.stringify(object);
    return { message: { role: "assistant", content }, usage: {
      prompt_tokens: countTokens(messageText(request.messages)), completion_tokens: countTokens(content)
    } };
  }
  const content = `I can help with that. ${prompt ? `You asked: ${prompt.slice(0, 240)}` : "Please share more details."}`;
  return {
    message: { role: "assistant", content },
    usage: { prompt_tokens: countTokens(messageText(request.messages)), completion_tokens: countTokens(content) }
  };
}

async function forEachSseEvent(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];
  const dispatch = async () => {
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (data === "[DONE]") return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw Object.assign(new Error("Provider returned malformed SSE JSON"), { status: 502, retryable: true });
    }
    await onEvent(event);
  };
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line) await dispatch();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (done) break;
  }
  if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart());
  await dispatch();
}

async function callProvider(provider, request, outputRepair, onDelta = null) {
  if (provider.local) return localCompletion(request);
  const messages = outputRepair
    ? [...request.messages, { role: "system", content: "Return only valid JSON matching the requested JSON schema." }]
    : request.messages;
  if (provider.kind === "gemini") {
    const systemParts = [];
    const contents = [];
    const toolNames = new Map();
    for (const message of messages) {
      if (message.role === "system" || message.role === "developer") {
        systemParts.push({ text: typeof message.content === "string" ? message.content : "" });
        continue;
      }
      if (message.role === "tool") {
        let response;
        try {
          response = JSON.parse(message.content);
        } catch {
          response = { result: message.content };
        }
        contents.push({ role: "user", parts: [{
          functionResponse: {
            name: message.name || toolNames.get(message.tool_call_id) || "tool",
            response
          }
        }] });
        continue;
      }
      const parts = [];
      if (typeof message.content === "string" && message.content) parts.push({ text: message.content });
      else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part && part.type === "text" && typeof part.text === "string") parts.push({ text: part.text });
          else if (part && part.type === "image_url" && part.image_url && typeof part.image_url.url === "string") {
            const dataUri = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(part.image_url.url);
            if (dataUri) parts.push({ inlineData: { mimeType: dataUri[1], data: dataUri[2] } });
          }
        }
      }
      for (const toolCall of message.tool_calls || []) {
        if (toolCall.type === "function" && toolCall.function) {
          if (toolCall.id) toolNames.set(toolCall.id, toolCall.function.name);
          let args = {};
          try {
            args = JSON.parse(toolCall.function.arguments || "{}");
          } catch {
            throw Object.assign(new Error(`Invalid JSON arguments for tool ${toolCall.function.name}`), { retryable: false });
          }
          parts.push({ functionCall: { name: toolCall.function.name, args } });
        }
      }
      if (parts.length) contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
    }

    const generationConfig = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.max_tokens !== undefined) generationConfig.maxOutputTokens = request.max_tokens;
    if (request.response_format && request.response_format.type === "json_schema") {
      generationConfig.responseMimeType = "application/json";
      const schema = request.response_format.json_schema && request.response_format.json_schema.schema;
      if (schema) generationConfig.responseSchema = schema;
    } else if (request.response_format && request.response_format.type === "json_object") {
      generationConfig.responseMimeType = "application/json";
    }

    const payload = { contents };
    if (systemParts.length) payload.systemInstruction = { parts: systemParts };
    if (Object.keys(generationConfig).length) payload.generationConfig = generationConfig;
    if (request.tools && request.tools.length) {
      payload.tools = [{
        functionDeclarations: request.tools
          .filter(tool => tool.type === "function" && tool.function)
          .map(tool => ({
            name: tool.function.name,
            description: tool.function.description || "",
            parameters: tool.function.parameters || { type: "object", properties: {} }
          }))
      }];
      if (request.tool_choice === "none") {
        payload.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      } else if (request.tool_choice === "required") {
        payload.toolConfig = { functionCallingConfig: { mode: "ANY" } };
      } else if (request.tool_choice && typeof request.tool_choice === "object" &&
        request.tool_choice.function && request.tool_choice.function.name) {
        payload.toolConfig = { functionCallingConfig: {
          mode: "ANY", allowedFunctionNames: [request.tool_choice.function.name]
        } };
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const endpoint = `${provider.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(provider.model)}:${
        onDelta ? "streamGenerateContent?alt=sse" : "generateContent"}`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": provider.apiKey },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (!response.ok) {
        const errorResult = await response.json().catch(() => ({}));
        throw Object.assign(new Error(errorResult.error && errorResult.error.message || `Gemini returned HTTP ${response.status}`), {
          status: response.status,
          providerCode: errorResult.error && (errorResult.error.status || errorResult.error.code),
          retryable: response.status === 429 || response.status >= 500
        });
      }
      if (onDelta) {
        let content = "";
        const toolCalls = [];
        let usageMetadata = null;
        await forEachSseEvent(response, async event => {
          usageMetadata = event.usageMetadata || usageMetadata;
          const parts = event.candidates && event.candidates[0] && event.candidates[0].content &&
            event.candidates[0].content.parts || [];
          for (const part of parts) {
            if (typeof part.text === "string") {
              content += part.text;
              await onDelta({ content: part.text }, provider);
            }
            if (part.functionCall && part.functionCall.name) {
              const index = toolCalls.length;
              const toolCall = {
                id: `call_${crypto.randomBytes(5).toString("hex")}`,
                type: "function",
                function: {
                  name: part.functionCall.name,
                  arguments: JSON.stringify(part.functionCall.args || {})
                }
              };
              toolCalls.push(toolCall);
              await onDelta({ tool_calls: [{ index, ...toolCall }] }, provider);
            }
          }
        });
        const promptTokens = Number(usageMetadata && usageMetadata.promptTokenCount) ||
          countTokens(messageText(messages));
        const completionTokens = Number(usageMetadata && usageMetadata.candidatesTokenCount) ||
          countTokens(content);
        return {
          message: { role: "assistant", content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
          usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens }
        };
      }
      const result = await response.json().catch(() => ({}));
      const candidate = result.candidates && result.candidates[0];
      if (!candidate || !candidate.content || !Array.isArray(candidate.content.parts)) {
        throw Object.assign(new Error("Gemini returned no completion candidate"), { retryable: false });
      }
      const text = candidate.content.parts.filter(part => typeof part.text === "string").map(part => part.text).join("");
      const toolCalls = candidate.content.parts.filter(part => part.functionCall && part.functionCall.name)
        .map(part => ({
          id: `call_${crypto.randomBytes(5).toString("hex")}`,
          type: "function",
          function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) }
        }));
      return {
        message: { role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        usage: {
          prompt_tokens: Number(result.usageMetadata && result.usageMetadata.promptTokenCount) || countTokens(messageText(messages)),
          completion_tokens: Number(result.usageMetadata && result.usageMetadata.candidatesTokenCount) || countTokens(text)
        }
      };
    } catch (error) {
      if (error.name === "AbortError") error.retryable = true;
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  const payload = {
    model: provider.model,
    messages,
    stream: Boolean(onDelta)
  };
  for (const key of ["temperature", "max_tokens", "tools", "tool_choice", "response_format"]) {
    if (request[key] !== undefined) payload[key] = request[key];
  }
  if (onDelta) payload.stream_options = { include_usage: true };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${provider.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) {
      const errorResult = await response.json().catch(() => ({}));
      throw Object.assign(new Error(errorResult.error && errorResult.error.message || `Provider returned HTTP ${response.status}`), {
        status: response.status,
        providerCode: errorResult.error && (errorResult.error.code || errorResult.error.type),
        retryable: response.status === 429 || response.status >= 500
      });
    }
    if (onDelta) {
      let content = "";
      const toolCalls = [];
      let usage = null;
      let finishReason = null;
      await forEachSseEvent(response, async event => {
        if (event.usage) usage = event.usage;
        const choice = event.choices && event.choices[0];
        if (!choice) return;
        const delta = choice.delta || {};
        if (typeof delta.content === "string") content += delta.content;
        if (Array.isArray(delta.tool_calls)) {
          for (const part of delta.tool_calls) {
            const index = Number(part.index) || 0;
            const current = toolCalls[index] || {
              id: part.id || `call_${crypto.randomBytes(5).toString("hex")}`,
              type: part.type || "function",
              function: { name: "", arguments: "" }
            };
            if (part.id) current.id = part.id;
            if (part.type) current.type = part.type;
            if (part.function && part.function.name) current.function.name += part.function.name;
            if (part.function && part.function.arguments) current.function.arguments += part.function.arguments;
            toolCalls[index] = current;
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
        if (delta.content !== undefined || delta.tool_calls !== undefined || delta.role !== undefined) {
          await onDelta(delta, provider);
        }
      });
      return {
        message: { role: "assistant", content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        usage: {
          prompt_tokens: Number(usage && usage.prompt_tokens) || countTokens(messageText(messages)),
          completion_tokens: Number(usage && usage.completion_tokens) || countTokens(content)
        },
        finishReason
      };
    }
    const result = await response.json().catch(() => ({}));
    const choice = result.choices && result.choices[0];
    if (!choice || !choice.message) throw new Error("Provider returned no completion choice");
    return {
      message: choice.message,
      usage: {
        prompt_tokens: Number(result.usage && result.usage.prompt_tokens) || countTokens(messageText(messages)),
        completion_tokens: Number(result.usage && result.usage.completion_tokens) || countTokens(choice.message.content)
      }
    };
  } catch (error) {
    if (error.name === "AbortError") error.retryable = true;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function validateSchema(value, schema) {
  if (!schema || !schema.schema) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return "Output is not valid JSON";
  }
  const cacheKey = JSON.stringify(schema.schema);
  let validator = schemaValidators.get(cacheKey);
  try {
    if (!validator) {
      validator = ajv.compile(schema.schema);
      schemaValidators.set(cacheKey, validator);
      if (schemaValidators.size > 100) schemaValidators.delete(schemaValidators.keys().next().value);
    }
  } catch (error) {
    return `Invalid JSON Schema: ${error.message}`;
  }
  if (validator(parsed)) return null;
  return validator.errors.map(issue =>
    `${issue.instancePath || "Output"} ${issue.message || "does not match the schema"}`).join("; ");
}

function pushTrace(trace) {
  const record = { embeddingTokens: 0, ...trace };
  if (traceWorker) traceWorker.postMessage(record);
  else traceQueue.push(record);
}

function drainTraces() {
  if (drainingTraces) return;
  drainingTraces = true;
  try {
    while (traceQueue.length) {
      const t = traceQueue.shift();
      insertTrace.run(t.id, t.teamId, t.route, t.provider, t.promptTokens, t.completionTokens, t.embeddingTokens || 0,
        t.costInr, t.latencyMs, t.cacheHit ? 1 : 0, t.fallback ? 1 : 0, t.status, t.createdAt);
    }
  } finally {
    drainingTraces = false;
  }
}

function estimateCost(provider, usage) {
  return (usage.prompt_tokens + usage.completion_tokens) * provider.cost / 1000;
}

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

function reserveStreamingBudget(team, request, explicitMaxTokens = true) {
  const prompt = messageText(cleanMessages(request.messages || []));
  const estimatedPromptTokens = Math.max(countTokens(prompt), Math.ceil(prompt.length / 2) + 32);
  const candidates = routeProviders(team.policy, request.model);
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

function authenticate(req) {
  const authorization = req.headers.authorization || "";
  const key = authorization.match(/^Bearer\s+(.+)$/i);
  if (!key) return null;
  const hash = crypto.createHash("sha256").update(key[1]).digest("hex");
  const team = teamForKey.get(hash);
  return team ? { ...team, keyHash: hash } : null;
}

function isBlocked(messages, topics) {
  const text = messageText(messages).toLowerCase();
  return topics.find(topic => topic && text.includes(String(topic).toLowerCase()));
}

async function runCompletion(req, team, body, options = {}) {
  const started = Date.now();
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
  if (cacheEnabled) {
    const cached = exactCached || getCached(team.id, request, query, team.policy);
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
  const requestId = options.requestId || crypto.randomUUID();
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
  if (cacheable && !options.bypassCache) setCached(team.id, request, query,
    { result, provider: selected.name, usage: output.usage }, team.policy);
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

function requireAdmin(req, res) {
  if (!ADMIN_TOKEN || (req.headers["x-admin-token"] || "") !== ADMIN_TOKEN) {
    sendJson(res, 401, { error: { message: "Invalid admin token", type: "authentication_error" } });
    return false;
  }
  return true;
}

function newApiKey() {
  return `tomato_${crypto.randomBytes(24).toString("hex")}`;
}

function renderTemplate(template, variables) {
  return template.replace(/\{\{(\w+)\}\}/g,
    (_, key) => String(variables && variables[key] !== undefined ? variables[key] : ""));
}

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

function openAiError(error) {
  const type = error.status === 429 ? "rate_limit_error"
    : error.status >= 500 ? "server_error"
      : error.status === 401 ? "authentication_error" : "invalid_request_error";
  return { error: { message: error.message, type,
    code: error.code || null } };
}

async function handleChat(req, res) {
  const gatewayStarted = performance.now();
  const benchmarkTiming = EVAL_MODE && req.headers["x-tomato-benchmark"] === "true";
  const team = authenticate(req);
  if (!team) return sendJson(res, 401, { error: { message: "Invalid or missing API key", type: "authentication_error" } });
  if (!rpmAllowed(team)) {
    pushTrace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
      promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: 0, cacheHit: false,
      fallback: false, status: 429, createdAt: now() });
    return sendJson(res, 429, { error: { message: "Requests per minute limit exceeded", type: "rate_limit_error", code: "rpm_exceeded" } });
  }
  const body = await readBody(req);
  if (!Array.isArray(body.messages) || !body.messages.length) {
    pushTrace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
      promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: 0, cacheHit: false,
      fallback: false, status: 400, createdAt: now() });
    return sendJson(res, 400, { error: { message: "messages must be a non-empty array", type: "invalid_request_error" } });
  }
  const allowedRoles = new Set(["system", "user", "assistant", "tool"]);
  const invalidMessageIndex = body.messages.findIndex(message =>
    !message || typeof message !== "object" || Array.isArray(message) || !allowedRoles.has(message.role));
  if (invalidMessageIndex !== -1) {
    pushTrace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
      promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: 0, cacheHit: false,
      fallback: false, status: 400, createdAt: now() });
    return sendJson(res, 400, { error: {
      message: `messages[${invalidMessageIndex}].role is required and must be system, user, assistant, or tool`,
      type: "invalid_request_error",
      param: `messages[${invalidMessageIndex}].role`
    } });
  }
  const explicitMaxTokens = body.max_tokens !== undefined;
  const maxTokens = body.max_tokens === undefined ? 1024 : Number(body.max_tokens);
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) {
    pushTrace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
      promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: 0, cacheHit: false,
      fallback: false, status: 400, createdAt: now() });
    return sendJson(res, 400, { error: { message: "max_tokens must be an integer from 1 to 8192", type: "invalid_request_error" } });
  }
  body.max_tokens = maxTokens;
  let reservation = null;
  let completionBody = body;
  if (body.stream) {
    try {
      reservation = reserveStreamingBudget(team, completionBody, explicitMaxTokens);
    } catch (error) {
      pushTrace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
        promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: 0, cacheHit: false,
        fallback: false, status: error.status || 500, createdAt: now() });
      return sendJson(res, error.status || 500, openAiError(error));
    }
  }
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
  let streamStarted = false;
  let streamModel = body.model || "auto";
  const streamHeaders = providerName => ({
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-tomato-provider": providerName,
    ...(benchmarkTiming ? {
      trailer: "x-tomato-provider-time-ms, x-tomato-stream-forwarding-ms, x-tomato-gateway-overhead-ms"
    } : {})
  });
  const writeStreamChunk = (delta, finishReason = null) => {
    const chunk = {
      id: completionId,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: streamModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    };
    return res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  try {
    const completion = await runCompletion(req, team, completionBody, {
      reservation,
      explicitMaxTokens,
      completionId,
      onDelta: body.stream ? async (delta, provider) => {
        if (res.destroyed) return;
        if (!streamStarted) {
          streamStarted = true;
          if (body.model === "auto" || !body.model) streamModel = provider.model;
          res.writeHead(200, streamHeaders(provider.name));
          if (!writeStreamChunk({ role: "assistant" })) {
            await new Promise(resolve => res.once("drain", resolve));
          }
        }
        if (!writeStreamChunk(delta)) await new Promise(resolve => res.once("drain", resolve));
      } : undefined
    });
    queueShadowComparison(team, completionBody, completion);
    if (!body.stream) {
      res.setHeader("x-tomato-provider", completion.provider);
      res.setHeader("x-tomato-cache-hit", String(completion.cacheHit));
      return sendJson(res, 200, completion.result);
    }
    const result = completion.result;
    const hadProviderDeltas = streamStarted;
    if (!streamStarted) {
      streamStarted = true;
      streamModel = result.model;
      res.writeHead(200, streamHeaders(completion.provider));
      writeStreamChunk({ role: "assistant" });
    }
    const choice = result.choices[0];
    if (!hadProviderDeltas) {
      if (choice.message.tool_calls) {
        writeStreamChunk({ tool_calls: choice.message.tool_calls.map((call, index) => ({ index, ...call })) });
      } else if (choice.message.content) {
        writeStreamChunk({ content: choice.message.content });
      }
    }
    writeStreamChunk({}, choice.finish_reason);
    if (body.stream_options && body.stream_options.include_usage) {
      res.write(`data: ${JSON.stringify({
        id: completionId, object: "chat.completion.chunk", created: result.created, model: result.model,
        choices: [], usage: result.usage
      })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    if (benchmarkTiming) {
      const gatewayOverheadMs = Math.max(0,
        performance.now() - gatewayStarted - completion.providerElapsedMs + completion.streamForwardingMs);
      res.addTrailers({
        "x-tomato-provider-time-ms": completion.providerElapsedMs.toFixed(3),
        "x-tomato-stream-forwarding-ms": completion.streamForwardingMs.toFixed(3),
        "x-tomato-gateway-overhead-ms": gatewayOverheadMs.toFixed(3)
      });
    }
    res.end();
  } catch (error) {
    releaseStreamingBudget(team.id, reservation);
    if (res.headersSent) {
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify(openAiError(error))}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      return;
    }
    sendJson(res, error.status || 500, openAiError(error));
  }
}

async function callGateway(apiKey, request, body) {
  const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  if (request.headers["x-tomato-chaos"]) headers["x-tomato-chaos"] = request.headers["x-tomato-chaos"];
  const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: "POST", headers, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(result.error && result.error.message || "Gateway request failed"), {
      status: response.status, code: result.error && result.error.code
    });
  }
  return { result, provider: response.headers.get("x-tomato-provider") };
}

function paginationParams(url, defaultSize, maxSize, defaultLimit) {
  const rawPage = url.searchParams.get("page");
  const rawSize = url.searchParams.get("page_size");
  const paged = rawPage !== null || rawSize !== null;
  const pageSize = Math.min(maxSize, Math.max(1, Number(rawSize) || defaultSize));
  const page = Math.max(1, Number(rawPage) || 1);
  const limit = Math.min(maxSize, Math.max(1, Number(url.searchParams.get("limit")) || defaultLimit));
  return { paged, page, pageSize, limit, offset: (page - 1) * pageSize };
}

function paginationMeta(total, page, pageSize) {
  return { total, page, page_size: pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === "GET /health") return sendJson(res, 200, { status: "ok" });
    if (route === "GET /") {
      const html = fs.readFileSync(path.join(__dirname, "public", "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": html.length });
      return res.end(html);
    }
    if (route === "POST /v1/chat/completions") return await handleChat(req, res);
    if (EVAL_MODE && route === "POST /api/eval/team") {
      const body = await readBody(req);
      const created = createTeam(body.name || "eval-team", body);
      return sendJson(res, 201, { api_key: created.api_key });
    }
    if (EVAL_MODE && route === "GET /api/eval/providers") {
      return sendJson(res, 200, { providers: providers.filter(p => p.name !== "local-safe").map(p => p.name) });
    }
    if (!url.pathname.startsWith("/api/")) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("Not found");
    }
    if (route !== "POST /api/agent/refund" && !requireAdmin(req, res)) return;
    if (route === "GET /api/teams") {
      const paging = paginationParams(url, 10, 100, 100);
      const total = db.prepare("SELECT COUNT(*) AS count FROM teams").get().count;
      const rows = paging.paged
        ? db.prepare(`SELECT id, name, rpm, budget_inr, spent_inr, token_budget, tokens_used,
            blocked_topics, policy, shadow_enabled, shadow_sample_rate, shadow_candidate,
            shadow_budget_inr, shadow_spent_inr, created_at FROM teams
            ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(paging.pageSize, paging.offset)
        : db.prepare(`SELECT id, name, rpm, budget_inr, spent_inr, token_budget, tokens_used,
            blocked_topics, policy, shadow_enabled, shadow_sample_rate, shadow_candidate,
            shadow_budget_inr, shadow_spent_inr, created_at FROM teams ORDER BY created_at DESC`).all();
      return sendJson(res, 200, {
        teams: rows.map(t => ({ ...t, blocked_topics: JSON.parse(t.blocked_topics) })),
        ...paginationMeta(total, paging.paged ? paging.page : 1, paging.paged ? paging.pageSize : paging.limit)
      });
    }
    if (route === "POST /api/teams") {
      const body = await readBody(req);
      const created = createTeam(body.name || "team", body);
      return sendJson(res, 201, created);
    }
    const teamMatch = /^\/api\/teams\/([^/]+)$/.exec(url.pathname);
    if (teamMatch && req.method === "PATCH") {
      const body = await readBody(req);
      const existing = getTeam.get(teamMatch[1]);
      if (!existing) return sendJson(res, 404, { error: "Team not found" });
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
      if (!Number.isInteger(rpm) || rpm < 1) return sendJson(res, 400, { error: "rpm must be a positive integer" });
      if (!Number.isFinite(budget) || budget < 0) return sendJson(res, 400, { error: "budget_inr must be a non-negative number" });
      if (!Number.isInteger(tokenBudget) || tokenBudget < 0) {
        return sendJson(res, 400, { error: "token_budget must be a non-negative integer" });
      }
      if (!Array.isArray(blockedTopics) || blockedTopics.some(topic => typeof topic !== "string")) {
        return sendJson(res, 400, { error: "blocked_topics must be an array of strings" });
      }
      if (!["cheapest", "fastest", "best-quality"].includes(policy)) {
        return sendJson(res, 400, { error: "policy must be cheapest, fastest, or best-quality" });
      }
      if (typeof shadowEnabled !== "boolean") {
        return sendJson(res, 400, { error: "shadow_enabled must be a boolean" });
      }
      if (!Number.isFinite(shadowSampleRate) || shadowSampleRate < 0 || shadowSampleRate > 1) {
        return sendJson(res, 400, { error: "shadow_sample_rate must be between 0 and 1" });
      }
      if (typeof shadowCandidate !== "string") {
        return sendJson(res, 400, { error: "shadow_candidate must be a provider name" });
      }
      if (!Number.isFinite(shadowBudget) || shadowBudget < 0) {
        return sendJson(res, 400, { error: "shadow_budget_inr must be a non-negative number" });
      }
      const configuredCandidate = providers.find(provider =>
        provider.name === shadowCandidate && !provider.local && provider.apiKey);
      if (shadowEnabled && (!configuredCandidate || shadowSampleRate <= 0 || shadowBudget <= 0)) {
        return sendJson(res, 400, {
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
        shadowBudget
      };
      db.prepare(`UPDATE teams SET rpm = ?, budget_inr = ?, token_budget = ?, policy = ?, blocked_topics = ?,
        shadow_enabled = ?, shadow_sample_rate = ?, shadow_candidate = ?, shadow_budget_inr = ? WHERE id = ?`)
        .run(updated.rpm, updated.budget, updated.tokenBudget, updated.policy, updated.topics,
          updated.shadowEnabled, updated.shadowSampleRate, updated.shadowCandidate, updated.shadowBudget, teamMatch[1]);
      return sendJson(res, 200, {
        id: teamMatch[1],
        ...updated,
        shadow_enabled: Boolean(updated.shadowEnabled),
        shadow_sample_rate: updated.shadowSampleRate,
        shadow_candidate: updated.shadowCandidate,
        shadow_budget_inr: updated.shadowBudget,
        blocked_topics: JSON.parse(updated.topics)
      });
    }
    const keyRoute = /^\/api\/teams\/([^/]+)\/keys$/.exec(url.pathname);
    if (keyRoute && req.method === "GET") {
      if (!getTeam.get(keyRoute[1])) return sendJson(res, 404, { error: "Team not found" });
      return sendJson(res, 200, { keys: db.prepare(
        "SELECT id, label, created_at FROM api_keys WHERE team_id = ? ORDER BY created_at ASC"
      ).all(keyRoute[1]) });
    }
    if (keyRoute && req.method === "POST") {
      if (!getTeam.get(keyRoute[1])) return sendJson(res, 404, { error: "Team not found" });
      const body = await readBody(req);
      const label = typeof body.label === "string" ? body.label.trim() : "additional";
      if (!label || label.length > 120) return sendJson(res, 400, { error: "Key label must be 1 to 120 characters" });
      const apiKey = newApiKey();
      db.prepare("INSERT INTO api_keys (id, key_hash, team_id, label, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(crypto.randomUUID(), crypto.createHash("sha256").update(apiKey).digest("hex"), keyRoute[1], label, now());
      return sendJson(res, 201, { api_key: apiKey, label });
    }
    const revokeKeyRoute = /^\/api\/teams\/([^/]+)\/keys\/([^/]+)$/.exec(url.pathname);
    if (revokeKeyRoute && req.method === "DELETE") {
      const keys = db.prepare("SELECT id FROM api_keys WHERE team_id = ? ORDER BY created_at ASC").all(revokeKeyRoute[1]);
      if (!getTeam.get(revokeKeyRoute[1])) return sendJson(res, 404, { error: "Team not found" });
      if (!keys.some(key => key.id === revokeKeyRoute[2])) return sendJson(res, 404, { error: "API key not found" });
      if (keys.length <= 1) return sendJson(res, 409, { error: "A team must retain at least one API key" });
      db.prepare("DELETE FROM api_keys WHERE id = ? AND team_id = ?").run(revokeKeyRoute[2], revokeKeyRoute[1]);
      return sendJson(res, 200, { revoked: true });
    }
    if (route === "GET /api/providers") return sendJson(res, 200, { providers: providers.filter(p => p.name !== "local-safe").map(({ name, model, cost, quality, local, apiKey }) => ({ name, model, cost_per_1k_tokens_inr: cost, quality, configured: Boolean(local || apiKey) })) });
    if (route === "GET /api/metrics") {
      const summary = db.prepare(`SELECT COUNT(*) AS requests,
        SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
        SUM(cost_inr) AS spend_inr, AVG(latency_ms) AS avg_latency_ms,
        SUM(cache_hit) AS cache_hits FROM traces`).get();
      const percentiles = db.prepare("SELECT latency_ms FROM traces ORDER BY latency_ms").all().map(row => row.latency_ms);
      const percentile = p => percentiles.length ? percentiles[Math.ceil(p * percentiles.length) - 1] : 0;
      const teams = db.prepare(`SELECT t.id, t.name, t.budget_inr, t.spent_inr, t.token_budget, t.tokens_used,
        SUM(tr.cost_inr) AS spend_inr, COUNT(tr.id) AS requests
        FROM teams t LEFT JOIN traces tr ON tr.team_id = t.id GROUP BY t.id ORDER BY spend_inr DESC`).all();
      return sendJson(res, 200, { ...summary, error_rate: summary.requests ? summary.errors / summary.requests : 0,
        p50_latency_ms: percentile(0.5), p95_latency_ms: percentile(0.95), teams });
    }
    const traceDetailRoute = /^\/api\/traces\/([^/]+)$/.exec(url.pathname);
    if (traceDetailRoute && req.method === "GET") {
      const trace = db.prepare(`SELECT tr.*, t.name AS team_name FROM traces tr
        JOIN teams t ON t.id = tr.team_id WHERE tr.id = ?`).get(traceDetailRoute[1]);
      return trace ? sendJson(res, 200, { trace }) : sendJson(res, 404, { error: "Trace not found" });
    }
    if (route === "GET /api/traces") {
      const paging = paginationParams(url, 10, 100, 100);
      const filters = [];
      const params = [];
      const teamId = url.searchParams.get("team_id");
      if (teamId) { filters.push("tr.team_id = ?"); params.push(teamId); }
      const status = url.searchParams.get("status");
      if (status === "error") filters.push("tr.status >= 400");
      else if (status === "ok") filters.push("tr.status < 400");
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const total = db.prepare(`SELECT COUNT(*) AS count FROM traces tr ${where}`).get(...params).count;
      const pageSize = paging.paged ? paging.pageSize : paging.limit;
      const page = paging.paged ? paging.page : 1;
      const rows = paging.paged
        ? db.prepare(`SELECT tr.*, t.name AS team_name FROM traces tr
            JOIN teams t ON t.id = tr.team_id ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
            .all(...params, pageSize, paging.offset)
        : db.prepare(`SELECT tr.*, t.name AS team_name FROM traces tr
            JOIN teams t ON t.id = tr.team_id ${where} ORDER BY created_at DESC LIMIT ?`)
            .all(...params, paging.limit);
      return sendJson(res, 200, { traces: rows, ...paginationMeta(total, page, pageSize) });
    }
    const shadowDetailRoute = /^\/api\/shadow\/([^/]+)$/.exec(url.pathname);
    if (shadowDetailRoute && req.method === "GET") {
      const comparison = db.prepare(`SELECT sc.*, t.name AS team_name FROM shadow_comparisons sc
        JOIN teams t ON t.id = sc.team_id WHERE sc.id = ?`).get(shadowDetailRoute[1]);
      return comparison ? sendJson(res, 200, { comparison }) : sendJson(res, 404, { error: "Shadow comparison not found" });
    }
    if (route === "GET /api/shadow") {
      const paging = paginationParams(url, 10, 100, 50);
      const summary = db.prepare(`SELECT COUNT(*) AS comparisons,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'skipped_budget' THEN 1 ELSE 0 END) AS skipped_budget,
        SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END) AS dropped,
        SUM(CASE WHEN status = 'completed' AND output_changed = 1 THEN 1 ELSE 0 END) AS changed,
        SUM(candidate_cost_inr) AS candidate_spend_inr,
        AVG(CASE WHEN status = 'completed' THEN candidate_latency_ms END) AS avg_candidate_latency_ms
        FROM shadow_comparisons`).get();
      const filters = [];
      const params = [];
      const teamId = url.searchParams.get("team_id");
      if (teamId) { filters.push("sc.team_id = ?"); params.push(teamId); }
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const total = db.prepare(`SELECT COUNT(*) AS count FROM shadow_comparisons sc ${where}`).get(...params).count;
      const pageSize = paging.paged ? paging.pageSize : paging.limit;
      const page = paging.paged ? paging.page : 1;
      const comparisons = paging.paged
        ? db.prepare(`SELECT sc.*, t.name AS team_name FROM shadow_comparisons sc
            JOIN teams t ON t.id = sc.team_id ${where} ORDER BY sc.created_at DESC LIMIT ? OFFSET ?`)
            .all(...params, pageSize, paging.offset)
        : db.prepare(`SELECT sc.*, t.name AS team_name FROM shadow_comparisons sc
            JOIN teams t ON t.id = sc.team_id ${where} ORDER BY sc.created_at DESC LIMIT ?`)
            .all(...params, paging.limit);
      return sendJson(res, 200, {
        summary: {
          ...summary,
          comparisons: summary.comparisons || 0,
          completed: summary.completed || 0,
          failed: summary.failed || 0,
          skipped_budget: summary.skipped_budget || 0,
          dropped: summary.dropped || 0,
          changed: summary.changed || 0,
          candidate_spend_inr: summary.candidate_spend_inr || 0,
          avg_candidate_latency_ms: summary.avg_candidate_latency_ms || 0,
        },
        queue: {
          pending: shadowQueue.length,
          running: shadowActive,
          capacity: SHADOW_QUEUE_CAPACITY,
          pending_bytes: shadowQueueBytes,
          max_bytes: SHADOW_QUEUE_MAX_BYTES
        },
        comparisons,
        ...paginationMeta(total, page, pageSize)
      });
    }
    if (route === "GET /api/analytics/spend") {
      const requestedDate = url.searchParams.get("date");
      const date = requestedDate || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) {
        return sendJson(res, 400, { error: "date must be a valid YYYY-MM-DD date in UTC" });
      }
      const startUtc = `${date}T00:00:00.000Z`;
      const endUtc = new Date(Date.parse(startUtc) + 86400000).toISOString();
      const teams = db.prepare(`SELECT t.id AS team_id, t.name,
        COALESCE(SUM(tr.cost_inr), 0) AS spend_inr, COUNT(tr.id) AS request_count
        FROM teams t LEFT JOIN traces tr ON tr.team_id = t.id
          AND tr.created_at >= ? AND tr.created_at < ?
        GROUP BY t.id
        HAVING COUNT(tr.id) > 0
        ORDER BY spend_inr DESC, t.name COLLATE NOCASE ASC`).all(startUtc, endUtc);
      return sendJson(res, 200, {
        date,
        timezone: "UTC",
        start_utc: startUtc,
        end_utc_exclusive: endUtc,
        currency: "INR",
        total_spend_inr: teams.reduce((sum, team) => sum + team.spend_inr, 0),
        request_count: teams.reduce((sum, team) => sum + team.request_count, 0),
        top_spending_team: teams[0] || null,
        teams
      });
    }
    if (route === "GET /api/cache") {
      return sendJson(res, 200, { entries: cacheEntries.length, hit_rate: (() => {
        const row = db.prepare("SELECT SUM(cache_hit) AS hits, COUNT(*) AS total FROM traces").get();
        return row.total ? row.hits / row.total : 0;
      })() });
    }
    const promptRoute = /^\/api\/prompts\/([^/]+)$/.exec(url.pathname);
    if (promptRoute && req.method === "POST") {
      const body = await readBody(req);
      const previous = db.prepare("SELECT MAX(version) AS version FROM prompts WHERE name = ?").get(promptRoute[1]);
      const version = (previous.version || 0) + 1;
      db.prepare("INSERT INTO prompts (name, version, template, active, created_at) VALUES (?, ?, ?, 0, ?)")
        .run(promptRoute[1], version, String(body.template || ""), now());
      return sendJson(res, 201, { name: promptRoute[1], version });
    }
    const activePromptRoute = /^\/api\/prompts\/([^/]+)\/active$/.exec(url.pathname);
    if (activePromptRoute && req.method === "GET") {
      const prompt = db.prepare("SELECT name, version, template, created_at FROM prompts WHERE name = ? AND active = 1")
        .get(activePromptRoute[1]);
      return prompt ? sendJson(res, 200, { prompt }) : sendJson(res, 404, { error: "No active prompt version" });
    }
    const promptVersion = /^\/api\/prompts\/([^/]+)\/versions\/(\d+)\/promote$/.exec(url.pathname);
    if (promptVersion && req.method === "POST") {
      const exists = db.prepare("SELECT 1 AS yes FROM prompts WHERE name = ? AND version = ?").get(promptVersion[1], Number(promptVersion[2]));
      if (!exists) return sendJson(res, 404, { error: "Prompt version not found" });
      db.prepare("UPDATE prompts SET active = 0 WHERE name = ?").run(promptVersion[1]);
      db.prepare("UPDATE prompts SET active = 1 WHERE name = ? AND version = ?").run(promptVersion[1], Number(promptVersion[2]));
      return sendJson(res, 200, { name: promptVersion[1], active_version: Number(promptVersion[2]) });
    }
    if (route === "GET /api/prompts") {
      return sendJson(res, 200, { prompts: db.prepare("SELECT name, version, template, active, created_at FROM prompts ORDER BY name, version DESC").all() });
    }
    if (route === "POST /api/evals/datasets") {
      const body = await readBody(req);
      if (!Array.isArray(body.cases)) return sendJson(res, 400, { error: "cases must be an array" });
      const id = crypto.randomUUID();
      db.prepare("INSERT INTO eval_datasets (id, name, cases, created_at) VALUES (?, ?, ?, ?)")
        .run(id, body.name || "dataset", JSON.stringify(body.cases), now());
      return sendJson(res, 201, { id, name: body.name || "dataset" });
    }
    if (route === "GET /api/evals/datasets") {
      return sendJson(res, 200, { datasets: db.prepare("SELECT id, name, created_at FROM eval_datasets").all() });
    }
    if (route === "POST /api/evals/runs") {
      const body = await readBody(req);
      const dataset = db.prepare("SELECT * FROM eval_datasets WHERE id = ?").get(body.dataset_id);
      if (!dataset) return sendJson(res, 404, { error: "Eval dataset not found" });
      const id = crypto.randomUUID();
      db.prepare("INSERT INTO eval_runs (id, dataset_id, results, status, created_at) VALUES (?, ?, '[]', 'queued', ?)")
        .run(id, dataset.id, now());
      setImmediate(() => runEvalBackground(id, dataset, body));
      return sendJson(res, 202, { id, status: "queued" });
    }
    if (route === "GET /api/evals/runs") {
      return sendJson(res, 200, { runs: db.prepare("SELECT id, dataset_id, results, status, error, created_at FROM eval_runs ORDER BY created_at DESC").all()
        .map(row => ({ ...row, results: JSON.parse(row.results) })) });
    }
    if (route === "POST /api/agent/refund") {
      const body = await readBody(req);
      const apiKey = body.api_key;
      if (typeof apiKey !== "string" || !apiKey) return sendJson(res, 401, { error: "A valid platform API key is required" });
      const orderId = String(body.order_id || "ORD-1001");
      const promptName = String(body.prompt_name || "refund-agent");
      const activePrompt = db.prepare("SELECT template, version FROM prompts WHERE name = ? AND active = 1").get(promptName);
      const systemPrompt = activePrompt
        ? renderTemplate(activePrompt.template, { order_id: orderId })
        : "You are a helpful Tomato refund specialist. Look up the order before answering.";
      const toolSpec = [{
        type: "function",
        function: { name: "lookup_order", description: "Look up order status and refund eligibility", parameters: {
          type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"]
        } }
      }];
      const first = await callGateway(apiKey, req, { model: "auto", messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: `Check order ${orderId} and explain refund eligibility.` }
      ], tools: toolSpec, tool_choice: "required" });
      const toolCall = first.result.choices[0].message.tool_calls && first.result.choices[0].message.tool_calls[0];
      if (!toolCall || toolCall.function.name !== "lookup_order") {
        return sendJson(res, 502, { error: "The model did not return the required lookup_order tool call" });
      }
      const args = JSON.parse(toolCall.function.arguments);
      if (!args || typeof args.order_id !== "string" || !/^ORD-\d+$/i.test(args.order_id)) {
        return sendJson(res, 502, { error: "The model returned an invalid order identifier" });
      }
      const orderRow = db.prepare("SELECT id, status, amount_inr, refundable FROM orders WHERE id = ?")
        .get(args.order_id.toUpperCase());
      const order = orderRow ? { ...orderRow, refundable: Boolean(orderRow.refundable) } : null;
      const final = await callGateway(apiKey, req, { model: "auto", messages: [
        { role: "system", content: "Explain the refund decision briefly based on the tool result. Never promise an unapproved refund." },
        { role: "user", content: `Order ${args.order_id} result: ${JSON.stringify(order)}. Customer asked about a refund.` }
      ] });
      return sendJson(res, 200, { order_id: args.order_id, order, answer: final.result.choices[0].message.content,
        prompt_name: promptName, prompt_version: activePrompt ? activePrompt.version : null,
        providers: [first.provider, final.provider], traces: "Open the dashboard traces for this team." });
    }
    sendJson(res, 404, { error: "API route not found" });
  } catch (error) {
    if (!res.headersSent) sendJson(res, error.status || 500, error.status ? openAiError(error) : { error: { message: "Internal server error" } });
    if (!error.status) console.error(`${now()} request failed: ${redact(error.message)}`);
  }
}

function start() {
  traceWorker = new Worker(path.join(__dirname, "trace-worker.js"), {
    workerData: { databasePath: path.join(DATA_DIR, "tomato.sqlite") }
  });
  traceWorker.on("message", message => {
    if (message.type === "error") console.error(`${now()} trace persistence failed: ${redact(message.message)}`);
    if (message.type === "closed") {
      db.close();
      process.exit(0);
    }
  });
  traceWorker.on("error", error => {
    console.error(`${now()} trace worker failed: ${redact(error.message)}`);
    traceWorker = null;
  });
  traceWorker.on("exit", code => {
    if (code !== 0 && traceWorker) {
      console.error(`${now()} trace worker exited with code ${code}`);
      traceWorker = null;
    }
  });
  for (const trace of traceQueue.splice(0)) traceWorker.postMessage(trace);
  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      console.error(`${now()} request handler failed: ${redact(error.message)}`);
      sendJson(res, 500, { error: { message: "Internal server error" } });
    });
  });
  server.listen(PORT, () => {
    gatewayUrl = `http://127.0.0.1:${server.address().port}`;
    console.log(`Tomato AI Platform listening on :${server.address().port}`);
    console.info(JSON.stringify({
      timestamp: now(),
      event: "provider_configuration",
      providers: providers.filter(provider => !provider.local)
        .map(provider => ({ name: provider.name, configured: Boolean(provider.apiKey) }))
    }));
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.close(() => {
        if (traceWorker) traceWorker.postMessage({ type: "close" });
        else {
          drainTraces();
          db.close();
          process.exit(0);
        }
      });
    });
  }
  return server;
}

if (require.main === module) start();

module.exports = { redact, vectorize, similarity, validateSchema, start, closeDatabase: () => db.close() };
