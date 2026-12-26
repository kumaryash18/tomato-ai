# Architecture

Tomato AI Platform is a single Node.js service built with Fastify. The gateway, admin API, dashboard, reference refund agent, evaluation runner, and remote MCP endpoint share one process and one SQLite database.

## Component diagram

```mermaid
flowchart LR
  client[API clients] --> app[Fastify application]
  browser[Dashboard browser] --> app
  app --> gateway[Chat completion route]
  gateway --> ab[A/B variant assignment, basic random split]
  ab --> controls[Authentication, RPM, guardrails, budgets]
  controls --> pii[PII detection and redaction: Indian formats and Hindi text]
  pii --> completion[Completion pipeline]
  completion --> cache[Process-local exact and semantic cache]
  completion --> router[Provider routing, retries, circuit breakers]
  router --> adapters[Provider adapters]
  adapters --> gemini[Gemini API]
  adapters --> groq[Groq API]
  adapters --> local[Deterministic local fallback]
  completion --> traceQueue[Trace handoff]
  traceQueue --> worker[Trace worker thread]
  worker --> sqlite[(SQLite)]
  app --> admin[Admin routes and dashboard]
  admin --> sqlite
  admin --> eval[In-process evaluation runner]
  eval --> adapters
  gateway --> shadow[Opt-in shadow queue]
  shadow --> adapters
  shadow --> pii
  shadow --> sqlite
  app --> remoteMcp[Remote Streamable HTTP MCP: /mcp]
  remoteMcp --> sqlite
  stdioMcp[Local stdio MCP server] --> spendApi[GET /api/analytics/spend]
  spendApi --> sqlite
  app --> agent[Refund reference agent]
  agent --> gateway
  agent --> sqlite
```

## Request flow

1. `POST /v1/chat/completions` authenticates a team API key and checks its per-minute limit before processing the request body.
2. For eligible `model: "auto"` requests on an A/B-enabled team, a random split assigns variant A (team policy) or B (`ab_b_policy`); the chosen policy drives budget reservation, cache keys, and provider routing, and traces record `ab-a:<policy>` or `ab-b:<policy>` for `GET /api/ab/metrics`.
3. The PII component detects and redacts Indian-format and Hindi-labeled PII (`detectPII()` reports typed spans; `redact()` replaces them) before the completion pipeline applies blocked-topic checks, eligible cache lookup, and budget reservation. Shadow comparisons and provider error logging reuse the same component.
4. The router orders configured providers according to the effective policy, retries retryable failures, and falls back to remaining providers. Local providers are the final fallback.
5. The selected adapter calls Gemini, Groq, or the deterministic local adapter. Streaming responses are returned as Server-Sent Events.
6. Usage and outcome metadata are handed to the trace worker for SQLite persistence. Eligible requests may also be sampled for a separate shadow comparison.

The refund reference agent calls the gateway twice: first to request the `lookup_order` tool call, then to produce a customer-facing explanation after the agent reads the local `orders` table. The tool lookup itself is application code, not a provider-side database connection.

Prompt evaluation runs asynchronously in the server process. For every requested prompt version and model selector, it renders each dataset case, calls the completion pipeline, and stores per-case outputs and summary statistics. Evaluations do not invoke the refund agent or read `orders`.

## Data model

SQLite is created under `TOMATO_DATA_DIR` (default `./data`) and uses WAL mode.

| Table | Purpose and key fields |
| --- | --- |
| `teams` | Team identity, routing policy, RPM/token/INR limits and usage, blocked topics, and shadow-traffic settings. |
| `api_keys` | Key metadata and a SHA-256 key hash; each row belongs to a team. The raw key is returned only when created. |
| `prompts` | Prompt templates keyed by `(name, version)`, with an `active` flag for live use. |
| `eval_datasets` | Named test cases stored as JSON in `cases`. |
| `eval_runs` | Run status and JSON results, associated with a dataset through `dataset_id`. Prompt name/version inputs are not stored as dedicated run columns. |
| `traces` | Per-completion route, provider, token counts, estimated cost, latency, cache/fallback flags, status, and timestamp. |
| `shadow_comparisons` | Primary/candidate provider outcomes, redacted outputs, timing, spend, status, and associated team/request IDs. |
| `orders` | Seeded mock order data used only by the refund reference agent. |

`api_keys`, `traces`, and `shadow_comparisons` have team relationships in the schema. `eval_runs.dataset_id` is used as a logical dataset reference; the schema does not declare it as a foreign key. Prompt versions are represented in evaluation result rows rather than by a prompt foreign key on `eval_runs`.

## Trade-offs and operational limits

- **One service, simple deployment:** routes and core logic are modular, but they are not separate services. This keeps local setup straightforward and makes the SQLite database easy to operate.
- **Single-instance persistence:** SQLite is shared with the trace worker, but RPM counters, circuit-breaker state, cache entries, and shadow work queues are process-local. Multiple server instances do not share these states.
- **Best-effort asynchronous work:** evaluations use an in-process `setImmediate` task, and shadow comparisons use a bounded in-memory queue. A process restart can lose queued work; these are not durable job systems.
- **Asynchronous trace writes:** the worker keeps SQLite writes off the provider-response path, but traces are not a durable message queue and persistence errors are reported in logs.
- **Estimated accounting:** provider and embedding prices are configurable estimates, not live billing data. Budget reservations are reconciled with returned usage where available.
- **Basic evaluation scoring:** `expected` is checked with a case-insensitive substring comparison. It is not a semantic judge or a complete quality measurement.
- **Local cache and fallbacks:** caching is limited to non-streaming, explicit `temperature: 0` requests without tools or structured output. Semantic matching requires Gemini embeddings; otherwise the cache can use exact matches. Local fallback responses are deterministic demo behavior, not a substitute for a production model.
- **Basic A/B routing:** variant assignment is a random per-request split of `model: "auto"` traffic with no sticky sessions, sample-size guard, or auto-promotion; circuit breakers are shared across variants, and metrics are derived from trace aggregates.
- **Privacy boundaries:** rule-based PII detection/redaction covers Indian formats (ASCII and Devanagari digits) and Hindi-labeled fields, but is not a general NER detector. `detectPII()` reports typed spans; `redact()` applies the same rules before prompts reach providers, cache, or shadow comparisons. Normal completion traces do not store prompt/response text; evaluation results and shadow comparisons do store outputs (shadow outputs are redacted and length-limited).

## Source layout

```text
server.js                 # Process entry point and trace-worker lifecycle
trace-worker.js           # SQLite trace persistence worker thread
mcp-server.mjs            # Local stdio MCP server
src/
  app.js                  # Fastify setup and route registration
  config.js               # Environment config and provider catalog
  db.js                   # SQLite schema and migrations
  budget.js               # API-key auth, RPM limits, budget reservations
  cache.js                # Exact and semantic prompt cache
  completion.js           # Completion pipeline and evaluation runner
  gateway-client.js       # Loopback gateway client for the refund agent
  privacy.js              # PII detection/redaction (incl. Hindi) and safe provider logging
  provider-client.js      # Gemini, OpenAI-compatible, and local adapters
  provider-router.js      # Routing policies and circuit breakers
  shadow.js               # Bounded asynchronous shadow-comparison queue
  traces.js               # Trace queue and worker lifecycle
  routes/
    agent.js              # POST /api/agent/refund
    chat.js               # POST /v1/chat/completions
    eval.js               # Optional evaluation bootstrap routes
    mcp.js                # Remote MCP endpoint
    admin/                # Team, observability, prompt, and eval APIs
```
