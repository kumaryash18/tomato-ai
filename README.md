# Tomato AI Platform

An OpenAI-compatible gateway and shared workspace for teams using Gemini and Groq. It includes team API keys, routing and fallback, budgets, guardrails, caching, traces, prompt versioning, evals, and a refund-agent demo.

## Quick start

Requirements: Node.js 22.5 or later.

```powershell
Copy-Item .env.example .env
# Edit .env: set TOMATO_ADMIN_TOKEN and at least one provider API key.
npm test
npm start
```

Open [http://localhost:8080](http://localhost:8080) for the dashboard. The start script loads `.env`. Never use the example admin token in a deployed environment.

## Configuration

| Variable | Purpose |
| --- | --- |
| `TOMATO_ADMIN_TOKEN` | Required for admin APIs and dashboard data. Admin routes fail closed when unset. |
| `TOMATO_EVAL_MODE` | Defaults to `false`. Enables the unauthenticated automated-test hooks described below; turn off outside testing. |
| `TOMATO_DATA_DIR` | SQLite database directory; defaults to `./data`. |
| `GEMINI_API_KEY` | Enables Gemini. |
| `GEMINI_MODEL` | Gemini model ID; defaults to `gemini-2.5-flash` if unset. `.env.example` contains a sample value. |
| `GEMINI_BASE_URL` | Gemini API base URL; defaults to Google's Generative Language API. |
| `GEMINI_EMBEDDING_MODEL` | Gemini embedding model used by semantic cache; defaults to `gemini-embedding-001`. |
| `GEMINI_COST_PER_1K_TOKENS_INR`, `GROQ_COST_PER_1K_TOKENS_INR`, `GEMINI_EMBEDDING_COST_PER_1K_TOKENS_INR` | INR estimates used for budget accounting; set these to your current provider rates. |
| `GROQ_API_KEY` | Enables Groq fallback/routing. |
| `GROQ_MODEL`, `GROQ_BASE_URL` | Optional Groq model and API endpoint overrides. |
| `TOMATO_CACHE_THRESHOLD`, `TOMATO_CACHE_TTL_SECONDS` | Semantic-cache similarity threshold and entry lifetime. |

Set one or both provider keys. Gemini uses Google's native API; the gateway translates chat messages, tool calls, and JSON-schema requests to and from the OpenAI-compatible gateway contract.

## Chat API

`POST /v1/chat/completions` requires a team key in `Authorization: Bearer <API_KEY>`.

```json
{
  "model": "auto",
  "messages": [
    { "role": "system", "content": "You are a helpful assistant." },
    { "role": "user", "content": "Help me check my order." }
  ],
  "temperature": 0
}
```

Supported features include chat completions, function tools, JSON-schema output, and incremental SSE responses when `stream: true`. Gemini and Groq stream text and tool-call deltas through the gateway. Every message needs a supported role: `system`, `user`, `assistant`, or `tool`.

`model: "auto"` routes using the team's policy. Policies are `cheapest`, `fastest`, and `best-quality`; routing uses configured providers and internal estimates/ordering, not live price or latency discovery. Sending `"model": "local"` explicitly selects the local adapter instead of applying the team policy. `X-Tomato-Chaos: fail-provider=gemini` or `fail-provider=groq` forces that provider to fail for the request so fallback can be tested.

JSON-schema constrained streams are validated before delivery, so that path buffers the provider result and may make one repair attempt. Requests without `max_tokens` use a 1,024-token output cap for budget reservation; explicit values must be between 1 and 8,192.

## Teams and admin API

Admin endpoints use `X-Admin-Token: <TOMATO_ADMIN_TOKEN>`.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/teams` | Create a team and one-time API key. Accepts `name`, `rpm`, `budget_inr`, `token_budget`, `policy`, and `blocked_topics`. |
| `GET /api/teams`, `PATCH /api/teams/{id}` | View or update team settings. |
| `GET /api/teams/{id}/keys` | List key IDs, labels, and creation timestamps for a team. |
| `POST /api/teams/{id}/keys` | Create an additional team API key. Accepts an optional `label`. |
| `DELETE /api/teams/{id}/keys/{keyId}` | Revoke a team API key; the team's final key cannot be revoked. |
| `GET /api/providers` | Provider configuration status. |
| `GET /api/metrics`, `GET /api/traces` | Workspace metrics and recent request traces. |
| `GET /api/cache` | Cache size and hit rate. |

API key secrets are returned only when created; store them securely. Key-list responses contain metadata only. The dashboard uses these admin APIs to manage team budgets, routing, blocked topics, and API keys alongside workspace usage and activity.

## Prompt registry and evals

Create prompt versions with `POST /api/prompts/{name}` and body `{"template":"Help {{topic}}"}`. Each call creates the next candidate version without changing the active version. Use `GET /api/prompts` to list versions, `GET /api/prompts/{name}/active` to read the active version, and `POST /api/prompts/{name}/versions/{version}/promote` to switch it without a deploy.

Create a dataset with `POST /api/evals/datasets`:

```json
{
  "name": "refund-smoke",
  "cases": [
    {
      "input": "Is this order eligible for a refund?",
      "expected": "refund",
      "variables": { "topic": "refund eligibility" }
    }
  ]
}
```

Start a run with `POST /api/evals/runs`, passing `dataset_id`, `prompt_name`, and optionally `prompt_versions` and `models`. For example: `{"dataset_id":"<dataset-id>","prompt_name":"refund","prompt_versions":[1,2],"models":["gemini","groq"]}`. Defaults use prompt versions 1 and 2 and the Gemini/Groq model selectors; if a provider is unavailable, normal routing fallback may be used and the actual provider is recorded. The endpoint returns `202` and a run ID; poll `GET /api/evals/runs` for status and results, including per-case expected/output/pass data and summary accuracy, average latency, and estimated cost.

**Eval limitation:** accuracy is a case-insensitive substring check against `expected`, not an LLM judge. The refund agent reads its active prompt at request time (default prompt name `refund-agent`; pass `prompt_name` to select another).

## Test hooks and reference agent

Set `TOMATO_EVAL_MODE=true` to enable these test hooks:

- `POST /api/eval/team` accepts optional `rpm`, `budget_inr`, and `blocked_topics`; returns `{"api_key":"..."}`.
- `GET /api/eval/providers` lists names accepted by the chaos header.

These two routes do not require the admin token. Disable eval mode outside automated testing.

`POST /api/agent/refund` accepts `{"api_key":"...","order_id":"ORD-1001"}`. The demo requires the model to call `lookup_order`, checks the seeded SQLite mock orders table, then asks the model to explain the result. Both model requests go through the gateway. The database contains `ORD-1001` (delivered/refundable) and `ORD-1002` (shipped/not refundable); traces appear in the dashboard.

## Operations and known limits

- Provider diagnostics are JSON logs: `provider_configuration`, `provider_attempt_failed`, and `provider_fallback_selected`. Error details are scrubbed; prompts and API keys are not intentionally logged.
- PII scrubbing uses format-based patterns for Indian phone numbers, emails, Aadhaar, and PAN. It is not a general-purpose PII detector.
- Cache entries are in-memory, team/model isolated, capped at 5,000, and expire by TTL. When Gemini is configured, semantic matches use Gemini embedding vectors; embedding usage is included in team token/spend accounting. Without Gemini, only exact cache matches are available. Only explicit `temperature: 0` requests without tools or structured output are cached.
- RPM counters and cache entries are process-local. SQLite WAL persists teams, keys, prompts, evals, orders, and traces. Requests reserve an estimated token/cost amount before provider calls and reconcile it against returned usage atomically. Provider costs are configurable estimates, not live price discovery.
- Trace writes are handed to a worker thread and do not wait for provider completion. The worker shares the SQLite database; eval jobs run in the server process and are not durable jobs.
- Circuit breakers open after three provider failures for 15 seconds, then allow a half-open probe. Retryable errors get one bounded retry before trying the next provider. Chaos fallback and mocked provider streaming/retry cases are covered by `npm test`.
- No 50-stream load-test results or provider-excluded latency measurements are claimed.

For a local Docker run:

```powershell
docker build -t tomato-ai-platform .
docker run --rm -p 8080:8080 `
  -e TOMATO_ADMIN_TOKEN=replace-with-a-long-random-secret `
  -e GEMINI_API_KEY=your-key `
  -v tomato-data:/app/data `
  tomato-ai-platform
```

For deployment, use a secret manager, TLS ingress, persistent storage, and shared rate-limit/cache/queue services before running multiple gateway instances.
