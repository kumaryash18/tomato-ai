const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Worker } = require("node:worker_threads");

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = path.resolve(process.env.TOMATO_DATA_DIR || "./data");
const EVAL_MODE = process.env.TOMATO_EVAL_MODE === "true";
const ADMIN_TOKEN = process.env.TOMATO_ADMIN_TOKEN || "";
const CACHE_THRESHOLD = Number(process.env.TOMATO_CACHE_THRESHOLD || 0.92);
const CACHE_TTL_MS = Number(process.env.TOMATO_CACHE_TTL_SECONDS || 300) * 1000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "tomato.sqlite"));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, rpm INTEGER NOT NULL DEFAULT 60,
    budget_inr REAL NOT NULL DEFAULT 1000, spent_inr REAL NOT NULL DEFAULT 0,
    token_budget INTEGER NOT NULL DEFAULT 100000, tokens_used INTEGER NOT NULL DEFAULT 0,
    blocked_topics TEXT NOT NULL DEFAULT '[]', policy TEXT NOT NULL DEFAULT 'cheapest',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS api_keys (
    key_hash TEXT PRIMARY KEY, team_id TEXT NOT NULL, label TEXT NOT NULL,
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
    cost_inr REAL NOT NULL, latency_ms INTEGER NOT NULL, cache_hit INTEGER NOT NULL,
    fallback INTEGER NOT NULL, status INTEGER NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(team_id) REFERENCES teams(id)
  );
`);
const teamColumns = new Set(db.prepare("PRAGMA table_info(teams)").all().map(column => column.name));
if (!teamColumns.has("token_budget")) db.exec("ALTER TABLE teams ADD COLUMN token_budget INTEGER NOT NULL DEFAULT 100000");
if (!teamColumns.has("tokens_used")) db.exec("ALTER TABLE teams ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0");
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
    cost: 0.1,
    quality: 0.93
  },
  {
    name: "groq",
    baseUrl: process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1",
    apiKey: process.env.GROQ_API_KEY || "",
    model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
    cost: 0.08,
    quality: 0.83
  },
  { name: "local", baseUrl: "", apiKey: "", model: "tomato-local", cost: 0.01, quality: 0.4, local: true },
  { name: "local-safe", baseUrl: "", apiKey: "", model: "tomato-local-safe", cost: 0.01, quality: 0.3, local: true }
];

const counters = new Map();
const breakers = new Map(providers.map(p => [p.name, { failures: 0, openUntil: 0 }]));
const cacheEntries = [];
const traceQueue = [];
let drainingTraces = false;
let traceWorker = null;
let gatewayUrl = "";

const insertTrace = db.prepare(`
  INSERT INTO traces (id, team_id, route, provider, prompt_tokens, completion_tokens,
    cost_inr, latency_ms, cache_hit, fallback, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
  for (const [key, value] of left) score += value * (right.get(key) || 0);
  return score;
}

function makeCacheKey(teamId, request) {
  const normalized = {
    teamId,
    messages: request.messages,
    tools: request.tools || null,
    schema: request.response_format || null,
    model: request.model === "auto" ? "auto" : request.model,
    temperature: request.temperature ?? 0
  };
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function getCached(teamId, request, query) {
  const exactKey = makeCacheKey(teamId, request);
  const currentTime = Date.now();
  for (let i = cacheEntries.length - 1; i >= 0; i--) {
    const entry = cacheEntries[i];
    if (entry.expiresAt <= currentTime) {
      cacheEntries.splice(i, 1);
      continue;
    }
    if (entry.teamId !== teamId || entry.model !== (request.model === "auto" ? "auto" : request.model)) continue;
    if (entry.key === exactKey || (request.temperature === 0 && !request.tools && !request.response_format &&
      similarity(entry.vector, query) >= CACHE_THRESHOLD)) {
      return entry.value;
    }
  }
  return null;
}

function setCached(teamId, request, query, value) {
  cacheEntries.push({
    teamId,
    model: request.model === "auto" ? "auto" : request.model,
    key: makeCacheKey(teamId, request),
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
    const namedIndex = configured.findIndex(p => p.name === requestedModel);
    if (namedIndex > 0) configured.unshift(...configured.splice(namedIndex, 1));
  }
  return [...configured, ...providers.filter(p => p.local)];
}

function parseChaos(req) {
  const match = /^fail-provider=([a-z0-9_-]+)$/i.exec(req.headers["x-tomato-chaos"] || "");
  return match ? match[1].toLowerCase() : "";
}

function breakerAvailable(providerName) {
  const state = breakers.get(providerName);
  return !state || state.openUntil <= Date.now();
}

function recordProviderSuccess(providerName) {
  const state = breakers.get(providerName);
  if (state) {
    state.failures = 0;
    state.openUntil = 0;
  }
}

function recordProviderFailure(providerName) {
  const state = breakers.get(providerName);
  if (!state) return;
  state.failures += 1;
  if (state.failures >= 3) {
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

async function callProvider(provider, request, outputRepair) {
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
      const endpoint = `${provider.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(
        request.model && request.model !== "auto" && request.model !== provider.name ? request.model : provider.model
      )}:generateContent`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": provider.apiKey },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(result.error && result.error.message || `Gemini returned HTTP ${response.status}`), {
        status: response.status,
        providerCode: result.error && (result.error.status || result.error.code),
        retryable: response.status === 429 || response.status >= 500
      });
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
    model: request.model && request.model !== "auto" && request.model !== provider.name ? request.model : provider.model,
    messages,
    stream: false
  };
  for (const key of ["temperature", "max_tokens", "tools", "tool_choice", "response_format"]) {
    if (request[key] !== undefined) payload[key] = request[key];
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${provider.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error && result.error.message || `Provider returned HTTP ${response.status}`), {
      status: response.status,
      providerCode: result.error && (result.error.code || result.error.type),
      retryable: response.status === 429 || response.status >= 500
    });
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
  const rules = schema.schema;
  if (rules.type === "object" && (parsed === null || Array.isArray(parsed) || typeof parsed !== "object")) return "Expected an object";
  if (rules.type === "array" && !Array.isArray(parsed)) return "Expected an array";
  if (rules.type === "string" && typeof parsed !== "string") return "Expected a string";
  if (rules.type === "number" && typeof parsed !== "number") return "Expected a number";
  for (const key of rules.required || []) {
    if (!(key in parsed)) return `Missing required property: ${key}`;
  }
  if (rules.type === "object" && rules.properties) {
    for (const [key, property] of Object.entries(rules.properties)) {
      if (parsed[key] !== undefined && property.type && typeof parsed[key] !== property.type &&
        !(property.type === "integer" && Number.isInteger(parsed[key]))) return `Invalid type for property: ${key}`;
    }
  }
  return null;
}

function pushTrace(trace) {
  if (traceWorker) traceWorker.postMessage(trace);
  else traceQueue.push(trace);
}

function drainTraces() {
  if (drainingTraces) return;
  drainingTraces = true;
  try {
    while (traceQueue.length) {
      const t = traceQueue.shift();
      insertTrace.run(t.id, t.teamId, t.route, t.provider, t.promptTokens, t.completionTokens,
        t.costInr, t.latencyMs, t.cacheHit ? 1 : 0, t.fallback ? 1 : 0, t.status, t.createdAt);
    }
  } finally {
    drainingTraces = false;
  }
}

function estimateCost(provider, usage) {
  return (usage.prompt_tokens + usage.completion_tokens) * provider.cost / 1000;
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
  const query = vectorize(messageText(safeMessages));
  const cacheable = !body.stream && !body.tools && !body.response_format && body.temperature === 0;
  if (cacheable && !options.bypassCache) {
    const cached = getCached(team.id, request, query);
    if (cached) {
      trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: cached.provider,
        promptTokens: cached.usage.prompt_tokens, completionTokens: cached.usage.completion_tokens,
        costInr: 0, latencyMs: Date.now() - started, cacheHit: true, fallback: false, status: 200, createdAt: now() });
      const result = { ...cached.result, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
      return { result, provider: cached.provider, usage: { prompt_tokens: 0, completion_tokens: 0 }, cacheHit: true, latencyMs: Date.now() - started };
    }
  }

  const chaosProvider = parseChaos(req);
  const candidates = routeProviders(team.policy, body.model);
  const requestId = options.requestId || crypto.randomUUID();
  let selected = null;
  let output = null;
  let lastError = null;
  let attempted = 0;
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
        let candidate = await callProvider(provider, request, false);
        const schemaIssue = body.response_format && body.response_format.type === "json_schema"
          ? validateSchema(candidate.message.content, body.response_format.json_schema)
          : null;
        if (schemaIssue) {
          candidate = await callProvider(provider, {
            ...request,
            messages: [...safeMessages, { role: "system", content: `Repair the previous output: ${schemaIssue}. Match the JSON schema exactly.` }]
          }, true);
          const remainingIssue = validateSchema(candidate.message.content, body.response_format.json_schema);
          if (remainingIssue) throw Object.assign(new Error(`Output did not satisfy JSON schema after repair: ${remainingIssue}`), { status: 502 });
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
        if (error.retryable === false || retry === 1 || chaosProvider === provider.name) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(50 * attempted, 200)));
      }
    }
    if (output) break;
  }
  if (!output || !selected) {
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
      promptTokens: countTokens(messageText(safeMessages)), completionTokens: 0, costInr: 0,
      latencyMs: Date.now() - started, cacheHit: false, fallback: attempted > 1, status, createdAt: now() });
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
          : "no_external_provider_configured"
    });
  }

  const cost = estimateCost(selected, output.usage);
  const totalTokens = output.usage.prompt_tokens + output.usage.completion_tokens;
  const spent = options.noTrace ? 0 : db.prepare("SELECT spent_inr FROM teams WHERE id = ?").get(team.id).spent_inr;
  const tokensUsed = options.noTrace ? 0 : db.prepare("SELECT tokens_used FROM teams WHERE id = ?").get(team.id).tokens_used;
  if (!options.noTrace && tokensUsed + totalTokens > team.token_budget) {
    trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: selected.name,
      promptTokens: output.usage.prompt_tokens, completionTokens: output.usage.completion_tokens,
      costInr: 0, latencyMs: Date.now() - started, cacheHit: false, fallback: attempted > 1, status: 429, createdAt: now() });
    throw Object.assign(new Error("Team token budget exhausted"), { status: 429, code: "token_budget_exceeded" });
  }
  if (!options.noTrace && spent + cost > team.budget_inr) {
    trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: selected.name,
      promptTokens: output.usage.prompt_tokens, completionTokens: output.usage.completion_tokens,
      costInr: 0, latencyMs: Date.now() - started, cacheHit: false, fallback: attempted > 1, status: 429, createdAt: now() });
    throw Object.assign(new Error("Team budget exhausted"), { status: 429, code: "budget_exceeded" });
  }
  if (!options.noTrace) db.prepare("UPDATE teams SET spent_inr = spent_inr + ?, tokens_used = tokens_used + ? WHERE id = ?")
    .run(cost, totalTokens, team.id);
  const result = {
    id: `chatcmpl-${crypto.randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model || selected.model,
    choices: [{ index: 0, message: output.message, finish_reason: output.message.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: output.usage.prompt_tokens, completion_tokens: output.usage.completion_tokens,
      total_tokens: output.usage.prompt_tokens + output.usage.completion_tokens }
  };
  if (cacheable) setCached(team.id, request, query, { result, provider: selected.name, usage: output.usage });
  trace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: selected.name,
    promptTokens: output.usage.prompt_tokens, completionTokens: output.usage.completion_tokens,
    costInr: cost, latencyMs: Date.now() - started, cacheHit: false, fallback: attempted > 1, status: 200, createdAt: now() });
  return { result, provider: selected.name, usage: output.usage, cacheHit: false, latencyMs: Date.now() - started };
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

function createTeam(name, options = {}) {
  const id = crypto.randomUUID();
  const apiKey = newApiKey();
  const keyHash = crypto.createHash("sha256").update(apiKey).digest("hex");
  const budget = options.budget_inr === undefined ? 1000 : Math.max(0, Number(options.budget_inr) || 0);
  const tokenBudget = options.token_budget === undefined ? 100000 : Math.max(0, Number(options.token_budget) || 0);
  const rpm = options.rpm === undefined ? 60 : Math.max(1, Number(options.rpm) || 1);
  db.prepare(`INSERT INTO teams (id, name, rpm, budget_inr, token_budget, blocked_topics, policy, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, name, rpm,
    budget, tokenBudget, JSON.stringify(options.blocked_topics || []),
    options.policy || "cheapest", now());
  db.prepare("INSERT INTO api_keys (key_hash, team_id, label, created_at) VALUES (?, ?, ?, ?)")
    .run(keyHash, id, "default", now());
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
        let latency = 0;
        let cost = 0;
        for (const testCase of cases) {
          const rendered = prompt.template.replace(/\{\{(\w+)\}\}/g,
            (_, key) => String(testCase.variables && testCase.variables[key] || ""));
          const messages = [{ role: "user", content: `${rendered}\n${testCase.input || ""}` }];
          const start = Date.now();
          const pseudoTeam = { id: "eval", policy: "cheapest", blocked_topics: "[]", budget_inr: 1e9 };
          const completion = await runCompletion({ headers: {} }, pseudoTeam,
            { model, messages, temperature: 0 }, { bypassCache: true, noTrace: true });
          latency += Date.now() - start;
          cost += estimateCost(providers.find(p => p.name === completion.provider), completion.usage);
          const output = completion.result.choices[0].message.content || "";
          scores.push(testCase.expected
            ? output.toLowerCase().includes(String(testCase.expected).toLowerCase())
            : Boolean(output));
        }
        rows.push({ prompt_version: version, model, accuracy: scores.filter(Boolean).length / Math.max(1, scores.length),
          latency_ms: latency / Math.max(1, scores.length), cost_inr: cost });
      }
    }
    db.prepare("UPDATE eval_runs SET results = ?, status = 'completed' WHERE id = ?").run(JSON.stringify(rows), runId);
  } catch (error) {
    db.prepare("UPDATE eval_runs SET status = 'failed', error = ? WHERE id = ?").run(redact(error.message), runId);
  }
}

function openAiError(error) {
  return { error: { message: error.message, type: error.status === 429 ? "rate_limit_error" : "invalid_request_error",
    code: error.code || null } };
}

async function handleChat(req, res) {
  const team = authenticate(req);
  if (!team) return sendJson(res, 401, { error: { message: "Invalid or missing API key", type: "authentication_error" } });
  if (!rpmAllowed(team)) return sendJson(res, 429, { error: { message: "Requests per minute limit exceeded", type: "rate_limit_error", code: "rpm_exceeded" } });
  const body = await readBody(req);
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return sendJson(res, 400, { error: { message: "messages must be a non-empty array", type: "invalid_request_error" } });
  }
  const allowedRoles = new Set(["system", "user", "assistant", "tool"]);
  const invalidMessageIndex = body.messages.findIndex(message =>
    !message || typeof message !== "object" || Array.isArray(message) || !allowedRoles.has(message.role));
  if (invalidMessageIndex !== -1) {
    return sendJson(res, 400, { error: {
      message: `messages[${invalidMessageIndex}].role is required and must be system, user, assistant, or tool`,
      type: "invalid_request_error",
      param: `messages[${invalidMessageIndex}].role`
    } });
  }
  try {
    const completion = await runCompletion(req, team, body);
    if (!body.stream) {
      res.setHeader("x-tomato-provider", completion.provider);
      res.setHeader("x-tomato-cache-hit", String(completion.cacheHit));
      return sendJson(res, 200, completion.result);
    }
    const result = completion.result;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-tomato-provider": completion.provider
    });
    const choice = result.choices[0];
    const delta = choice.message.tool_calls
      ? { tool_calls: choice.message.tool_calls.map((call, index) => ({ index, ...call })) }
      : { content: choice.message.content || "" };
    const chunk = { id: result.id, object: "chat.completion.chunk", created: result.created, model: result.model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: choice.finish_reason }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (error) {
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
      const teams = db.prepare("SELECT id, name, rpm, budget_inr, spent_inr, token_budget, tokens_used, blocked_topics, policy, created_at FROM teams ORDER BY created_at DESC").all();
      return sendJson(res, 200, { teams: teams.map(t => ({ ...t, blocked_topics: JSON.parse(t.blocked_topics) })) });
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
      const updated = {
        rpm: body.rpm === undefined ? existing.rpm : Math.max(1, Number(body.rpm)),
        budget: body.budget_inr === undefined ? existing.budget_inr : Math.max(0, Number(body.budget_inr)),
        tokenBudget: body.token_budget === undefined ? existing.token_budget : Math.max(0, Number(body.token_budget)),
        policy: body.policy === undefined ? existing.policy : body.policy,
        topics: body.blocked_topics === undefined ? existing.blocked_topics : JSON.stringify(body.blocked_topics)
      };
      if (!["cheapest", "fastest", "best-quality"].includes(updated.policy)) {
        return sendJson(res, 400, { error: "policy must be cheapest, fastest, or best-quality" });
      }
      db.prepare("UPDATE teams SET rpm = ?, budget_inr = ?, token_budget = ?, policy = ?, blocked_topics = ? WHERE id = ?")
        .run(updated.rpm, updated.budget, updated.tokenBudget, updated.policy, updated.topics, teamMatch[1]);
      return sendJson(res, 200, { id: teamMatch[1], ...updated, blocked_topics: JSON.parse(updated.topics) });
    }
    const keyRoute = /^\/api\/teams\/([^/]+)\/keys$/.exec(url.pathname);
    if (keyRoute && req.method === "POST") {
      if (!getTeam.get(keyRoute[1])) return sendJson(res, 404, { error: "Team not found" });
      const body = await readBody(req);
      const apiKey = newApiKey();
      db.prepare("INSERT INTO api_keys (key_hash, team_id, label, created_at) VALUES (?, ?, ?, ?)")
        .run(crypto.createHash("sha256").update(apiKey).digest("hex"), keyRoute[1], body.label || "additional", now());
      return sendJson(res, 201, { api_key: apiKey });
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
    if (route === "GET /api/traces") {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
      return sendJson(res, 200, { traces: db.prepare(`SELECT tr.*, t.name AS team_name FROM traces tr
        JOIN teams t ON t.id = tr.team_id ORDER BY created_at DESC LIMIT ?`).all(limit) });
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
      db.prepare("UPDATE prompts SET active = 0 WHERE name = ?").run(promptRoute[1]);
      db.prepare("INSERT INTO prompts (name, version, template, active, created_at) VALUES (?, ?, ?, 0, ?)")
        .run(promptRoute[1], version, String(body.template || ""), now());
      return sendJson(res, 201, { name: promptRoute[1], version });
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
      const toolSpec = [{
        type: "function",
        function: { name: "lookup_order", description: "Look up order status and refund eligibility", parameters: {
          type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"]
        } }
      }];
      const first = await callGateway(apiKey, req, { model: "auto", messages: [
        { role: "system", content: "You are a helpful Tomato refund specialist. Look up the order before answering." },
        { role: "user", content: `Check order ${orderId} and explain refund eligibility.` }
      ], tools: toolSpec, tool_choice: "auto" });
      const toolCall = first.result.choices[0].message.tool_calls && first.result.choices[0].message.tool_calls[0];
      if (!toolCall || toolCall.function.name !== "lookup_order") return sendJson(res, 200, { answer: first.result.choices[0].message.content, provider: first.provider });
      const args = JSON.parse(toolCall.function.arguments);
      const orders = { "ORD-1001": { status: "delivered", amount_inr: 1299, refundable: true }, "ORD-1002": { status: "shipped", amount_inr: 899, refundable: false } };
      const order = orders[args.order_id] || null;
      const final = await callGateway(apiKey, req, { model: "auto", messages: [
        { role: "system", content: "Explain the refund decision briefly based on the tool result. Never promise an unapproved refund." },
        { role: "user", content: `Order ${args.order_id} result: ${JSON.stringify(order)}. Customer asked about a refund.` }
      ] });
      return sendJson(res, 200, { order_id: args.order_id, order, answer: final.result.choices[0].message.content,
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

module.exports = { redact, vectorize, similarity, start, closeDatabase: () => db.close() };
