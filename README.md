# Tomato AI Platform

An OpenAI-compatible LLM gateway with team-scoped keys, provider routing and fallback, policy limits, a semantic response cache, PII scrubbing, async traces, prompt versioning, eval runs, and a small control-plane dashboard.

## Run locally

Requires Node.js 22.5+ (SQLite is provided by `node:sqlite`).

```powershell
Copy-Item .env.example .env
npm test
npm start
```

Set `TOMATO_ADMIN_TOKEN` to a long, secret value before using the admin API or exposing the service; admin routes fail closed when it is unset. `TOMATO_EVAL_MODE=true` enables the exact automated evaluation hooks; disable it in production. Data is persisted in `TOMATO_DATA_DIR` (default `./data`).

The local provider is deterministic and is intended for development and tests. Configure `GEMINI_API_KEY` and/or `GROQ_API_KEY` to enable real providers. Gemini uses Google's native Generative Language API; set `GEMINI_MODEL` (default `gemini-2.5-flash`) and optionally `GEMINI_BASE_URL`. Groq endpoint and model can be overridden with `GROQ_BASE_URL` and `GROQ_MODEL`. The gateway translates its OpenAI-compatible chat-completions messages, tool calls, and JSON-schema requests to Gemini's native API, then normalizes Gemini responses back to the same gateway contract. Routing prefers available providers according to the team's policy and falls back to local when external providers are unavailable.

Provider diagnostics are emitted as JSON lines to stderr/stdout. At startup, `provider_configuration` shows which external providers have credentials configured. On each failure, `provider_attempt_failed` includes the request ID, provider, attempt number, HTTP status, provider error code, retryability, and sanitized error message. `provider_fallback_selected` names the selected fallback and whether the cause was provider failures, open circuit breakers, or missing provider configuration. Prompts and API keys are not logged.

## API

`POST /v1/chat/completions` accepts OpenAI chat-completions payloads, bearer API keys, SSE streaming, and function tools. Every message must include a supported `role` (`system`, `user`, `assistant`, or `tool`) and `content`/tool-call data. Unknown model names (including `auto`) use the team's routing policy. The chaos hook `X-Tomato-Chaos: fail-provider=<name>` forces that provider to fail for that request, allowing the normal fallback path to run.

Create a team with `POST /api/teams` and `X-Admin-Token: <TOMATO_ADMIN_TOKEN>`. The response contains a one-time `api_key`. Set `TOMATO_EVAL_MODE=true` to enable:

- `POST /api/eval/team` with optional `rpm`, `budget_inr`, `blocked_topics`; returns `{"api_key":"..."}`.
- `GET /api/eval/providers` returning provider names accepted by the chaos header.

Admin endpoints under `/api` cover teams and policies, providers, traces, metrics, semantic-cache stats, prompt versions and promotion, and eval datasets/runs. The dashboard is served at `/`.

## Architecture and limitations

The gateway keeps provider calls on the request path and sends trace records to a dedicated Node worker thread; it does not wait for trace writes before responding. SQLite WAL backs teams, keys, prompt versions, eval datasets/runs, and traces. This single-instance design is intentionally a starter implementation; for multi-instance production use, move traces/eval jobs to a durable queue and use shared Redis/Postgres limits, budget reservations, and cache storage.

The cache uses a deterministic local token-vector similarity function (not an external embedding model), scopes entries by team/model, caches only explicit temperature-zero requests, excludes tool calls and structured output, applies a configurable threshold and TTL, and also checks an exact request key. It is an MVP trade-off: use a vetted embedding model and conservative per-task cache policies before enabling approximate matches on sensitive workloads. Per-team token and INR budgets are enforced using provider usage when supplied; external provider estimates are used only when usage is absent. The local provider returns deterministic usage estimates.

Provider circuit breakers open after three consecutive failures for 15 seconds, then allow requests again. A failure at a provider advances to the next eligible provider. Retryable failures get one bounded retry with backoff, then routing advances to the next provider. Eval runs execute asynchronously and store status/results for polling. The demo refund endpoint looks up a small in-memory mock orders table and sends both reasoning steps through the gateway.

## Deployment

Build and run with Docker:

```powershell
docker build -t tomato-ai-platform .
docker run --rm -p 8080:8080 -e TOMATO_ADMIN_TOKEN=replace-with-a-long-random-secret -e TOMATO_EVAL_MODE=true tomato-ai-platform
```

Use persistent storage mounted at `/app/data`, terminate TLS in a trusted ingress, and provide provider credentials through a secret manager. The included local provider makes the app testable without secrets; no production load-test results are claimed.
