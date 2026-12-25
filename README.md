# Tomato AI Platform

An OpenAI-compatible LLM gateway and internal platform for teams using Gemini and Groq. Tomato combines provider routing and resilience with team-level controls, prompt lifecycle management, asynchronous traces, evaluation tooling, and a working refund-resolution agent.

## Architecture

The current implementation is a single deployable Node.js service, not a set of independently deployed microservices. HTTP routing is built with **Fastify** (low overhead, declarative routes) while the gateway business logic stays in plain modules.

- **Gateway/data plane:** `POST /v1/chat/completions` authenticates team keys, applies limits and guardrails, selects providers, streams completions, and performs retries/fallback.
- **Control plane and dashboard:** the same HTTP service hosts admin APIs and the static dashboard for teams, keys, budgets, policies, prompts, traces, and shadow comparisons.
- **Persistence and background work:** SQLite stores teams, API keys, prompts, eval results, orders, and traces. A worker thread persists traces asynchronously. Eval execution and the bounded shadow queue run in the server process.
- **Reference application:** a refund agent invokes `lookup_order` against seeded mock orders, then uses the gateway to produce the customer-facing explanation.
- **MCP analytics:** a local stdio server exposes admin-wide spend analytics; the gateway also serves a remote, team-scoped Streamable HTTP MCP endpoint.

Provider requests stay on the gateway hot path; trace persistence is handed off asynchronously. The current SQLite and in-process components are suitable for a single-instance demonstration. Horizontal scaling requires shared storage, limits, cache, and durable queue services.

### Project structure

```text
server.js                 # Entry point: boot DB/trace worker, start Fastify app
trace-worker.js           # Worker thread for async trace persistence
src/
  app.js                  # Fastify app wiring, hooks, public/admin route registration
  config.js               # Environment config and provider catalog
  db.js                   # SQLite schema, migrations, prepared statements
  errors.js               # JSON-body parsing and OpenAI-compatible error handling
  budget.js               # API-key auth, RPM limits, streaming budget reservations
  cache.js                # Exact + semantic prompt cache
  completion.js           # Completion pipeline and eval runner
  gateway-client.js       # Loopback client for the refund reference agent
  privacy.js              # PII redaction and safe provider logging
  provider-client.js      # Gemini/OpenAI/local adapters and schema validation
  provider-router.js      # Policy routing and circuit breakers
  shadow.js               # Bounded async shadow-comparison queue
  teams.js                # Team provisioning shared by admin/eval routes
  traces.js               # Trace queue and worker lifecycle
  utils.js                # Shared helpers (tokens, pagination, templates)
  routes/
    chat.js               # POST /v1/chat/completions (SSE-aware)
    agent.js              # POST /api/agent/refund
    eval.js               # Eval-mode bootstrap routes
    mcp.js                # Authenticated remote MCP endpoint at POST /mcp
    admin/                # Admin teams, observability, prompts/evals routes
```

## Capabilities

- **OpenAI-compatible gateway:** chat completions, SSE streaming, tool calls, and JSON-schema output through Gemini and Groq adapters.
- **Routing and resilience:** team policies (`cheapest`, `fastest`, `best-quality`), bounded retries, fallback, and provider circuit breakers. Policies use configured provider ordering and estimates rather than live price or latency discovery.
- **Team controls:** per-team API keys, RPM limits, token and INR budgets, blocked-topic policies, and admin-managed routing.
- **Guardrails:** format-based redaction for Indian phone numbers, email, Aadhaar, and PAN before provider requests; blocked-topic checks; JSON-schema validation with one repair attempt.
- **Caching:** team/model-isolated semantic cache with TTL and configurable similarity threshold when embeddings are available. Caching is restricted to explicit `temperature: 0` requests without tools or structured output.
- **Prompt registry and evals:** versioned templates, datasets, asynchronous runs across prompt versions and model selectors, and promotion without a deploy.
- **Observability:** request traces, token and estimated INR accounting, route/provider/fallback/cache details, dashboard metrics, and daily team-spend analytics.
- **Shadow traffic:** opt-in asynchronous candidate comparisons with sampling, an isolated spend cap, and a bounded in-memory queue. Shadow results never change the primary response.
- **MCP bonus:** local admin-wide spend tools plus remote, team-scoped spend and recent-request tools.

## Local development

Requires Node.js 22.5 or later. Configure `.env` with `TOMATO_ADMIN_TOKEN` and provider API keys to exercise external models; `.env.example` lists supported variables.

```powershell
Copy-Item .env.example .env
npm ci
npm test
npm start
```

The HTTP service listens on port `8080` by default (or `PORT` when set); the dashboard is served from the same origin. `npm run load:test` runs the isolated synthetic streaming benchmark without calling real providers.

## Configuration

| Variable | Purpose |
| --- | --- |
| `TOMATO_ADMIN_TOKEN` | Admin API and dashboard authentication; admin routes fail closed when unset. |
| `TOMATO_EVAL_MODE` | Defaults to `false`; enables unauthenticated automated-test hooks when `true`. |
| `TOMATO_DATA_DIR` | SQLite database directory; defaults to `./data`. |
| `GEMINI_API_KEY`, `GROQ_API_KEY` | Enable the corresponding provider adapters. |
| `GEMINI_MODEL`, `GROQ_MODEL` | Optional provider model overrides. |
| `GEMINI_BASE_URL`, `GROQ_BASE_URL` | Optional provider API base URL overrides. |
| `GEMINI_EMBEDDING_MODEL` | Embedding model for semantic-cache matching; defaults to `gemini-embedding-001`. |
| `GEMINI_COST_PER_1K_TOKENS_INR`, `GROQ_COST_PER_1K_TOKENS_INR`, `GEMINI_EMBEDDING_COST_PER_1K_TOKENS_INR` | Configurable rates used for estimated INR accounting. |
| `TOMATO_CACHE_THRESHOLD`, `TOMATO_CACHE_TTL_SECONDS` | Semantic-cache similarity threshold and entry lifetime. |
| `TOMATO_SHADOW_QUEUE_CAPACITY`, `TOMATO_SHADOW_CONCURRENCY`, `TOMATO_SHADOW_QUEUE_MAX_BYTES` | Bounds for the in-process shadow queue. |
| `TOMATO_PLATFORM_URL` | Platform base URL used by the MCP server; defaults to `http://127.0.0.1:8080`. |
| `TOMATO_MCP_LOG_LEVEL` | MCP diagnostics: `off`, `info` (default), or `debug`. Logs are emitted to stderr. |
| `TOMATO_MCP_ALLOWED_ORIGINS` | Optional comma-separated exact Origin allowlist for remote MCP requests. Requests without an Origin are accepted; supplied origins must be listed. |

## Gateway API

`POST /v1/chat/completions` accepts a team key in `Authorization: Bearer <API_KEY>`.

```json
{
  "model": "auto",
  "messages": [
    { "role": "system", "content": "You are a helpful assistant." },
    { "role": "user", "content": "Help me check my order." }
  ],
  "temperature": 0,
  "stream": true
}
```

Supported message roles are `system`, `user`, `assistant`, and `tool`. `"model": "auto"` applies the team's routing policy; `"model": "local"` explicitly selects the local adapter. `X-Tomato-Chaos: fail-provider=gemini` or `fail-provider=groq` forces the named provider to fail for that request to exercise fallback.

Requests without `max_tokens` reserve for a 1,024-token output cap; explicit values must be between 1 and 8,192. JSON-schema constrained responses are validated before delivery. That path buffers the provider response and may issue one repair request.

## Control plane and dashboard

Admin APIs require `X-Admin-Token: <TOMATO_ADMIN_TOKEN>`. API-key secrets are returned only at creation; key-list responses contain metadata only.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/teams`, `GET /api/teams`, `PATCH /api/teams/{id}` | Create and manage teams, limits, policies, blocked topics, and shadow settings. |
| `GET/POST /api/teams/{id}/keys`, `DELETE /api/teams/{id}/keys/{keyId}` | Create, inspect, and revoke team keys. |
| `GET /api/providers` | Provider configuration status. |
| `GET /api/metrics`, `GET /api/traces`, `GET /api/traces/{id}` | Workspace metrics, request traces, and single-trace details. |
| `GET /api/cache` | Cache size and hit-rate metrics. |
| `GET /api/shadow`, `GET /api/shadow/{id}` | Shadow comparisons, spend, queue state, and single-comparison details. |

`GET /api/teams`, `GET /api/traces`, and `GET /api/shadow` accept `page` and `page_size` for pagination and return `total`, `page`, `page_size`, and `pages`. Traces also accept `team_id` and `status=ok|error` filters; shadow comparisons accept `team_id`. Existing `limit` usage remains supported.
| `GET /api/analytics/spend?date=YYYY-MM-DD` | UTC daily spend totals by team; defaults to yesterday. |

The dashboard visualizes p50/p95 latency, error rate, spend, per-team usage, recent traces, and shadow comparisons. The UI and APIs are served by the gateway process.

## Prompts and evaluations

`POST /api/prompts/{name}` creates a new candidate version from a template such as `{"template":"Help {{topic}}"}`. New versions do not become active automatically. `GET /api/prompts/{name}/active` reads the active version; `POST /api/prompts/{name}/versions/{version}/promote` promotes a version without a deployment.

Eval datasets are created through `POST /api/evals/datasets`. A case contains `input`, `expected`, and optional template `variables`. `POST /api/evals/runs` accepts `dataset_id`, `prompt_name`, and optional `prompt_versions` and `models`; it returns `202` and a run ID. `GET /api/evals/runs` reports per-case output and pass status, accuracy, average latency, and estimated cost. The runner compares prompt versions and model selectors; normal provider fallback may apply and the actual provider is recorded.

**Evaluation limitation:** pass/accuracy is a case-insensitive substring comparison against `expected`, not an LLM judge or a semantic quality score. Eval jobs execute in the server process and are not durable across restarts.

## Refund-agent reference app and test hooks

`POST /api/agent/refund` accepts `{"api_key":"...","order_id":"ORD-1001"}`. The agent must call `lookup_order`, reads the seeded SQLite mock orders, and sends the explanation request through the gateway. `ORD-1001` is delivered/refundable; `ORD-1002` is shipped/not refundable. Both model calls are visible in traces.

With `TOMATO_EVAL_MODE=true`, the automated-test hooks are available:

- `POST /api/eval/team` creates a team and one API key; optional fields are `rpm`, `budget_inr`, and `blocked_topics`.
- `GET /api/eval/providers` returns provider names accepted by the chaos header.

These hooks do not require the admin token and should remain disabled outside automated testing.

## Resilience, guardrails, and usage accounting

The gateway retries retryable provider errors once with bounded backoff, then can fall back to another configured provider. Circuit breakers open after three provider failures for 15 seconds and then allow a half-open probe. Team budgets reserve estimated capacity before provider calls and reconcile against returned provider usage. Provider rates are configurable estimates, not live pricing.

PII redaction is format-based, not a general-purpose detector. RPM counters and semantic cache entries are process-local. Only non-streaming requests with explicit `temperature: 0`, and without tools or structured output, are cache-eligible. With Gemini configured, cache matching uses embedding vectors; without it, only exact matches are available. Cache entries are isolated by team and model, expire by TTL, and are capped at 5,000. Cache hits are logged as structured events without prompt content.

## Shadow traffic

Shadow traffic is disabled by default. Per-team configuration selects a candidate provider, sample rate, and cumulative INR cap. Eligible primary completions enqueue already-redacted messages for asynchronous candidate calls; candidate work does not delay or change the user response. Tool definitions are not forwarded and candidate tool calls are never executed.

Comparison outputs are redacted and stored up to 4,000 characters. Output differences indicate textual change, not quality or correctness. Candidate spend is estimated and isolated from the primary team budget. Queue capacity and concurrency are bounded; saturation is counted as dropped. The queue is in-memory and best-effort, so queued jobs can be lost on process restart.

## Observability and benchmark

Trace persistence is handed to a worker thread and does not wait for provider completion. Traces record route, provider, usage, estimated cost, latency, cache hit, fallback, and status. Provider diagnostic events are JSON logs; error details are scrubbed and prompts/API keys are not intentionally logged.

`npm run load:test` starts an isolated gateway and local Groq-compatible mock stream provider, uses a temporary SQLite database, and makes no real provider calls. The default run is one warm-up wave and ten measured waves of 50 concurrent streams (550 requests total). It verifies 50 simultaneous mock streams and trace persistence for all requests. Unique prompts and `temperature: 0.7` prevent cache hits.

Five local runs on Windows NT 10.0.26300, Node v26.14.0, and an AMD Ryzen 3 5300U each observed 50 concurrent streams and 550 persisted traces:

| Metric | Five-run p95 range |
| --- | ---: |
| Provider-excluded gateway overhead | 17.27–17.77 ms |
| Full client-observed stream duration | 932–998 ms |
| Upstream provider-call span | 821–921 ms |
| Mock provider handler duration (300 ms target) | 405–438 ms |

Provider-excluded overhead passed the 50 ms target in these synthetic local runs. They are machine- and mock-provider-specific, not a production latency guarantee. The benchmark can be configured with `npm run load:test -- --concurrency=50 --rounds=10 --provider-ms=300`.

## MCP analytics

The **local stdio MCP server** exposes admin-wide `get_top_spending_team` and `get_team_spend` tools backed by the admin daily-spend API. Dates use UTC calendar days; omitted dates mean yesterday. Spend is aggregated from persisted traces using configured INR estimates. This server requires `TOMATO_ADMIN_TOKEN` and optionally uses `TOMATO_PLATFORM_URL`.

The gateway also exposes a **remote Streamable HTTP MCP server** at `POST /mcp`, on the same HTTPS origin as the platform. Authenticate with `Authorization: Bearer <TEAM_API_KEY>`. Remote tools are scoped to the authenticated key's team:

- `get_my_team_spend` returns that team's daily spend and request count. The date is UTC and defaults to yesterday.
- `get_my_recent_requests` returns recent trace metadata (provider, token counts, cost, latency, cache/fallback flags, status, and timestamp), but never prompt or message contents.

The remote endpoint applies the team's RPM limit and rejects supplied `Origin` headers unless they exactly match an entry in `TOMATO_MCP_ALLOWED_ORIGINS`. This prevents browser-origin requests from being accepted implicitly. The remote endpoint does not expose workspace-wide spend; use the local stdio server for admin-wide analytics.

For a Claude custom connector or another remote MCP client, configure the endpoint URL as `https://<platform-host>/mcp` and provide a team API key using Bearer authentication. The client must support Streamable HTTP. No separately deployed MCP process is needed for this remote endpoint; it is served by the gateway.

The local stdio process writes structured JSON diagnostics to stderr, keeping stdout available for MCP protocol messages. `TOMATO_MCP_LOG_LEVEL=debug` includes tool arguments and response data, which may contain team names and spend totals.

## Build and deployment

The Docker image uses Node.js 24, installs production dependencies from the lockfile, and starts `server.js`:

```powershell
docker build -t tomato-ai-platform .
docker run --rm -p 8080:8080 `
  --env-file .env `
  -e TOMATO_DATA_DIR=/app/data `
  -v tomato-data:/app/data `
  tomato-ai-platform
```

The mounted data directory must persist because it contains the SQLite database. Configure `TOMATO_ADMIN_TOKEN` and provider keys through the deployment platform's secret/environment facility. The current design assumes a single server instance: SQLite, RPM counters, cache, circuit-breaker state, and shadow queue are not shared across instances. Production horizontal scaling requires shared database/storage, distributed limits and cache, and a durable job queue.
