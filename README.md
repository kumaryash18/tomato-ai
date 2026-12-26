# Tomato AI Platform

Tomato AI Platform is an OpenAI-compatible LLM gateway and team control plane. It routes chat completions to Gemini or Groq, with a deterministic local fallback, and includes team controls, prompt evaluations, observability, shadow comparisons, a reference refund agent, and MCP spend-analytics tools.

Architecture, component flow, data model, and design trade-offs are documented in [ARCHITECTURE.md](./ARCHITECTURE.md).

## Quick start

**Requirements:** Node.js 22.5 or later and npm.

1. Copy `.env.example` to `.env`.
2. `npm ci`
3. `npm test`
4. `npm start`

Before starting, edit `.env`:

- Set `TOMATO_ADMIN_TOKEN` to a private local admin secret. For review, see **[TEST CREDENTIALS REQUIRED FOR REVIEWERS](#Test-access)** below.
- Add `GEMINI_API_KEY` and/or `GROQ_API_KEY` to use those providers. Both may be blank for local development; the gateway will use its deterministic local fallback.
- Keep `TOMATO_EVAL_MODE=false` unless you specifically need the unauthenticated evaluation bootstrap endpoints.

The service listens on `http://localhost:8080` by default. Open `/` for the dashboard and `/health` for a health check. The dashboard asks for the configured admin token; there is no separate username/password account system.

## Configuration and `.env.example`

[`.env.example`](./.env.example) is the checked-in configuration template. Copy it to `.env` and replace placeholders locally; do not commit API keys or real admin tokens. `npm start` and `npm run dev` load `.env` through Node's `--env-file` option.

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port; defaults to `8080`. |
| `TOMATO_ADMIN_TOKEN` | Required for admin APIs, dashboard data, and remote MCP access. |
| `TOMATO_EVAL_MODE` | Defaults to `false`. When `true`, enables unauthenticated test bootstrap routes; do not expose them to an untrusted network. |
| `TOMATO_DATA_DIR` | SQLite database directory; defaults to `./data`. |
| `GEMINI_API_KEY`, `GROQ_API_KEY` | Optional provider credentials. A provider without a key is not routed to. |
| `GEMINI_MODEL`, `GROQ_MODEL` | Provider model selectors; defaults are `gemini-2.5-flash` and `openai/gpt-oss-120b`. |
| `GEMINI_BASE_URL`, `GROQ_BASE_URL` | Provider API base URL overrides. |
| `GEMINI_EMBEDDING_MODEL` | Gemini embedding model for semantic-cache matching; defaults to `gemini-embedding-001`. |
| `GEMINI_COST_PER_1K_TOKENS_INR`, `GROQ_COST_PER_1K_TOKENS_INR`, `GEMINI_EMBEDDING_COST_PER_1K_TOKENS_INR` | Rates used for estimated INR accounting. |
| `TOMATO_CACHE_THRESHOLD`, `TOMATO_CACHE_TTL_SECONDS` | Semantic-cache similarity threshold and entry lifetime. |
| `TOMATO_PLATFORM_URL` | Platform URL used by the local stdio MCP server; defaults to `http://127.0.0.1:8080`. |
| `TOMATO_MCP_LOG_LEVEL` | Local stdio MCP diagnostics: `off`, `info`, or `debug`. Logs go to stderr. |
| `TOMATO_MCP_ALLOWED_ORIGINS` | Optional comma-separated exact Origin allowlist for remote MCP. Requests without an Origin are accepted. |

The MCP process does not automatically load `.env` when started with `npm run mcp`. To use the file directly, run `node --env-file=.env mcp-server.mjs`, or provide the variables through the MCP client's environment.

## Test access

> ### 🔑 **TEST CREDENTIALS REQUIRED FOR REVIEWERS**
>
> Enter **`replace-with-a-long-random-secret`** in the dashboard login, send it as **`X-Admin-Token: replace-with-a-long-random-secret`** on admin APIs, or use **`Authorization: Bearer replace-with-a-long-random-secret`** for `/mcp`.
>
> **This is a public example value for testing.**

There are **no seeded user accounts or separate test logins**; the value of `TOMATO_ADMIN_TOKEN` in your local `.env` is the admin credential. Send it as `X-Admin-Token` for admin APIs and enter it in the dashboard.

Create a test team to get a team API key:

**`POST /api/teams`**

Headers:

```text
X-Admin-Token: replace-with-a-long-random-secret
Content-Type: application/json
```

Request body:

```json
{ "name": "local-demo" }
```

Response (`201 Created`):

```json
{ "id": "<teamId>", "api_key": "<API_KEY>" }
```

The returned `api_key` is shown only when created. Use it as `Authorization: Bearer <API_KEY>` for `POST /v1/chat/completions`. The test suite's values such as `test-admin` are test fixtures, not credentials for a running server.

With `TOMATO_EVAL_MODE=true`, `POST /api/eval/team` can create a temporary test team and key (request body: `{"name":"eval-team"}`), and `GET /api/eval/providers` lists provider names accepted by the chaos-test header. These endpoints intentionally bypass admin authentication and should only be enabled in an isolated test environment.

## Feature status

| Feature | Status | Notes |
| --- | --- | --- |
| OpenAI-compatible chat completions | Implemented | Streaming, tool calls, JSON-schema responses, Gemini and Groq adapters, and local fallback. |
| Provider routing and resilience | Implemented | `cheapest`, `fastest`, and `best-quality` policies, bounded retries, fallback, and circuit breakers. Routing uses configured estimates, not live price or latency discovery. |
| Team controls | Implemented | Team API keys, RPM limits, token and INR budgets, blocked-topic policies, and provider policies. |
| Privacy and output guardrails | Implemented | Format-based detection and redaction for Indian phone numbers, email, Aadhaar, and PAN (ASCII or Devanagari digits), plus Hindi-labeled name, address, phone, Aadhaar, PAN, and email fields; blocked-topic checks; JSON-schema validation and one repair attempt. `detectPII()` returns typed spans; heuristic rules are not a general-purpose PII/NER detector. |
| Prompt registry and evaluations | Implemented | Versioned templates, datasets, asynchronous evaluations, and prompt promotion. Scoring is a case-insensitive substring check, not an LLM judge. |
| Dashboard and observability | Implemented | Metrics, traces, cache stats, daily spend analytics, shadow-comparison views, A/B team config, and A/B variant metrics. |
| Semantic cache | Implemented with limits | Only explicit `temperature: 0` non-streaming requests without tools or structured output are cacheable. Semantic matching requires Gemini embeddings; exact matching can be used without them. |
| Shadow traffic | Opt-in | Per-team sampling, candidate provider, spend cap, and bounded in-memory queue. Shadow results do not change the primary response. |
| A/B routing (basic) | Implemented with limits | Random per-request split of `model: "auto"` traffic between the team policy (A) and `ab_b_policy` (B); traces tagged `ab-a:<policy>` / `ab-b:<policy>` drive `GET /api/ab/metrics`. No sticky assignment, significance testing, or auto-promotion. |
| MCP spend analytics | Implemented | Local stdio and remote Streamable HTTP transports expose the same two admin-wide tools. |
| Multi-instance deployment | Not supported by current state model | SQLite, RPM counters, cache, circuit breakers, and background queues are designed for a single instance. |

## API and tool reference

### Chat gateway

`POST /v1/chat/completions`

Headers:

```text
Authorization: Bearer <API_KEY>
Content-Type: application/json
```

Request body:

```json
{
  "model": "auto",
  "messages": [
    { "role": "system", "content": "You are a helpful assistant." },
    { "role": "user", "content": "Summarize the latest request." }
  ],
  "temperature": 0
}
```

`"model": "auto"` applies the team's routing policy. `"model": "local"` explicitly selects the local adapter. Supported message roles are `system`, `user`, `assistant`, and `tool`. `X-Tomato-Chaos: fail-provider=gemini` or `fail-provider=groq` forces that provider to fail for a request to exercise retry and fallback behavior.

Without `max_tokens`, the gateway reserves for a 1,024-token output cap; explicit values must be between 1 and 8,192. JSON-schema constrained responses are validated and may trigger one repair request.

### Basic A/B routing

Enable A/B routing on a team with `PATCH /api/teams/:teamId` (header: `X-Admin-Token: <TOMATO_ADMIN_TOKEN>`):

Request body:

```json
{ "ab_enabled": true, "ab_b_policy": "cheapest", "ab_split": 0.5 }
```

Variant A uses the team's `policy`; variant B uses `ab_b_policy` (one of `cheapest`, `fastest`, `best-quality`). Eligible `model: "auto"` requests are split randomly by `ab_split`, tagged in traces as `ab-a:<policy>` or `ab-b:<policy>`, and summarized by `GET /api/ab/metrics?team_id=<teamId>`. Explicit non-`auto` models bypass A/B. With the default provider costs, `cheapest` and `fastest` both select Groq first, so use distinct policies such as `best-quality` vs `cheapest` to compare providers. To end the experiment, set `ab_enabled: false` and, if desired, update `policy` to the winning variant's policy.

### PII detection for Hindi text

`src/privacy.js` (also re-exported from `server.js`) exposes `detectPII(text)` and `redact(text)`. Both understand ASCII and Devanagari digits for Indian phone numbers and Aadhaar, email, and PAN formats, plus Hindi-labeled fields such as `नाम`, `पता`, `फ़ोन`, `आधार`, `पैन`, and `ईमेल`. `redact()` runs automatically on chat messages, tool definitions, shadow comparisons, and provider error logs before anything leaves the gateway.

```js
const { detectPII, redact } = require("./src/privacy");
detectPII("नाम: राहुल शर्मा, फोन: ९८७६५४३२१०");
// [{ type: "name_hi", value: "राहुल शर्मा", start: 5, end: 16 },
//  { type: "phone", value: "९८७६५४३२१०", start: 23, end: 33 }]
redact("नाम: राहुल शर्मा");
// "नाम: [REDACTED_NAME]"
```

Detection is rule-based: it relies on known formats and Hindi field labels, not a general Hindi NER model. Unlabeled names and free-form addresses in prose are not detected.

### Admin APIs

Admin APIs require `X-Admin-Token: <TOMATO_ADMIN_TOKEN>`. API-key secrets are returned only when created; list endpoints return key metadata.

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Service health check. |
| `GET /api/teams`, `POST /api/teams`, `PATCH /api/teams/:teamId` | Create and manage teams, limits, policies, blocked topics, and shadow settings. |
| `GET /api/teams/:teamId/keys`, `POST /api/teams/:teamId/keys`, `DELETE /api/teams/:teamId/keys/:keyId` | List metadata, create, and revoke team keys. |
| `GET /api/providers` | Provider configuration status. |
| `GET /api/metrics` | Workspace metrics and per-team usage. |
| `GET /api/ab/metrics?team_id=` | Live per-variant A/B counts, error rate, average and p95 latency, average cost, and cache-hit rate derived from traces. |
| `GET /api/traces`, `GET /api/traces/:traceId` | Request traces and single-trace details. |
| `GET /api/cache` | Cache size and hit-rate metrics. |
| `GET /api/shadow`, `GET /api/shadow/:comparisonId` | Shadow comparisons, spend, queue state, and comparison details. |
| `GET /api/analytics/spend?date=YYYY-MM-DD` | UTC daily spend by team; defaults to yesterday. |
| `GET /api/prompts` | List prompt templates and versions. |
| `POST /api/prompts/:name` | Create a candidate prompt version from a `template`. |
| `GET /api/prompts/:name/active` | Read the active prompt version. |
| `POST /api/prompts/:name/versions/:version/promote` | Promote a prompt version without deployment. |
| `GET /api/evals/datasets`, `POST /api/evals/datasets` | List or create evaluation datasets. |
| `POST /api/evals/runs`, `GET /api/evals/runs` | Start an evaluation or read run status/results. |

`GET /api/teams`, `GET /api/traces`, and `GET /api/shadow` accept `page` and `page_size`. Traces also accept `team_id` and `status=ok|error`; shadow comparisons accept `team_id`. Legacy `limit` usage remains supported.

#### Sample write requests

All endpoints below require `X-Admin-Token: <TOMATO_ADMIN_TOKEN>` and `Content-Type: application/json`. GET and DELETE endpoints have no request body.

**`POST /api/teams`**

```json
{
  "name": "local-demo",
  "rpm": 60,
  "budget_inr": 1000,
  "token_budget": 100000,
  "policy": "cheapest",
  "blocked_topics": ["guaranteed refund"]
}
```

Returns `201 Created` with `{ "id": "<teamId>", "api_key": "<API_KEY>" }`.

**`PATCH /api/teams/:teamId`**

```json
{
  "rpm": 120,
  "budget_inr": 2000,
  "policy": "best-quality",
  "blocked_topics": ["guaranteed refund"],
  "shadow_enabled": false,
  "ab_enabled": true,
  "ab_b_policy": "cheapest",
  "ab_split": 0.5
}
```

All fields are optional; see [Basic A/B routing](#basic-ab-routing) for the A/B fields.

**`POST /api/teams/:teamId/keys`**

```json
{ "label": "ci-runner" }
```

Returns `201 Created` with `{ "api_key": "<API_KEY>", "label": "ci-runner" }`.

**`POST /api/prompts/:name`**

```json
{ "template": "Answer briefly about order {{order_id}}." }
```

Returns `201 Created` with `{ "name": "<name>", "version": 1 }`.

**`POST /api/prompts/:name/versions/:version/promote`**

No request body; returns `{ "name": "<name>", "active_version": 1 }`.

**`POST /api/evals/datasets`**

```json
{
  "name": "refund-qa",
  "cases": [
    {
      "input": "Can I get a refund on ORD-1001?",
      "expected": "refund",
      "variables": { "order_id": "ORD-1001" }
    }
  ]
}
```

Returns `201 Created` with `{ "id": "<datasetId>", "name": "refund-qa" }`.

**`POST /api/evals/runs`**

```json
{
  "dataset_id": "<datasetId>",
  "prompt_name": "refund-agent",
  "prompt_versions": [1],
  "models": ["gemini", "groq"]
}
```

Returns `202 Accepted` with `{ "id": "<runId>", "status": "queued" }`.

### Reference refund agent

`POST /api/agent/refund` is not an admin route. It takes `Content-Type: application/json` and accepts a platform API key in the JSON body:

```json
{ "api_key": "<API_KEY>", "order_id": "ORD-1001" }
```

Optional fields: `prompt_name` (defaults to `refund-agent`). The agent requests the `lookup_order` tool call, looks up the seeded mock order in SQLite, and asks the gateway to explain the result. `ORD-1001` is delivered and refundable; `ORD-1002` is shipped and not refundable. The agent normally makes two gateway completions, each of which can produce its own trace.

### Prompt evaluations

Create an evaluation dataset with test cases containing `input`, `expected`, and optional template `variables`. Start a run with `dataset_id`, `prompt_name`, and optional `prompt_versions` and `models`; the endpoint returns `202` with a run ID. Read it with `GET /api/evals/runs`.

The runner tests each requested prompt-version/model combination and records output, pass status, accuracy, average latency, estimated cost, and the actual provider. A run does not automatically use the active prompt: `prompt_name` and version numbers must match stored prompt records. Missing prompt versions are skipped. Evaluation calls do not invoke `lookup_order` or query the `orders` table.

Pass status uses a case-insensitive substring comparison of the output with `expected`. It does not measure semantic correctness. Runs execute in the server process and are not durable across restarts.

### MCP analytics

Both MCP transports expose these tool names exactly:

- `get_top_spending_team` — highest-spend team for a UTC date; defaults to yesterday.
- `get_team_spend` — per-team spend and request counts for a UTC date, optionally filtered by a case-insensitive exact team name.

The local stdio server is started with `node --env-file=.env mcp-server.mjs` (or `npm run mcp` when its required environment variables are already set). It calls the platform's `GET /api/analytics/spend` endpoint using `TOMATO_ADMIN_TOKEN`.

The remote Streamable HTTP server is `POST /mcp` on the platform origin. It requires `Authorization: Bearer <TOMATO_ADMIN_TOKEN>` and `Content-Type: application/json`, and provides privileged, workspace-wide analytics; team keys are not accepted. If an `Origin` header is supplied, it must match an entry in `TOMATO_MCP_ALLOWED_ORIGINS`.

Sample JSON-RPC request body to call `get_top_spending_team`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "get_top_spending_team",
    "arguments": { "date": "2026-12-25" }
  }
}
```

Sample JSON-RPC request body to call `get_team_spend`:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "get_team_spend",
    "arguments": { "date": "2026-12-25", "team_name": "local-demo" }
  }
}
```

`date` and `team_name` are optional. MCP clients normally handle the `initialize` handshake and `tools/call` framing automatically.

## AI usage log

Each gateway completion records a trace with provider, routing policy, prompt and completion token counts, embedding tokens when used, estimated INR cost, latency, cache-hit and fallback flags, status, and timestamp. Traces are persisted asynchronously by a worker thread and are available through the dashboard, `GET /api/traces`, `GET /api/metrics`, and `GET /api/analytics/spend`.

Normal completion traces contain usage metadata, not prompt or response text. Evaluation results do store model outputs in `eval_runs`; shadow comparisons store redacted outputs, truncated to 4,000 characters. Costs are estimates based on configured rates, not provider invoices. Evaluation calls run with trace creation disabled and report their own results, latency, and estimated cost.

## Load test results

The local G2 benchmark used a mock provider with a 300 ms target, 50 concurrent streams, one 50-stream warm-up wave, and ten measured waves (500 measured streams):

| Metric | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Client-observed total latency | 735.38 ms | 1,009.47 ms | — |
| Provider-call time | 682.66 ms | 932.34 ms | — |
| Provider-excluded gateway overhead | 13.70 ms | 18.07 ms | 19.01 ms |

Provider-excluded p95 was below the 50 ms G2 target. These results are from a local mock-provider run, not a hosted performance guarantee.

## Deployment

The Docker image uses Node.js 24 and starts `server.js`:

```sh
docker build -t tomato-ai-platform .
docker run --rm -p 8080:8080 --env-file .env -e TOMATO_DATA_DIR=/app/data -v tomato-data:/app/data tomato-ai-platform
```

Persist `/app/data`, which contains the SQLite database. Supply admin and provider credentials through the deployment platform's secret/environment facility. The current in-process state and SQLite setup support a single instance; see [ARCHITECTURE.md](./ARCHITECTURE.md) for scaling constraints and design trade-offs.
