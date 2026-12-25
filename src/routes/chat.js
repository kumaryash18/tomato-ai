"use strict";

/**
 * POST /v1/chat/completions — the OpenAI-compatible gateway endpoint.
 *
 * Authentication and RPM limiting run in `preParsing` so they happen before
 * request bodies are read (matching the original gateway). SSE responses take
 * over the raw Fastify reply via `hijack()` to preserve streaming backpressure
 * and benchmark trailers.
 */

const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { EVAL_MODE } = require("../config");
const { now } = require("../utils");
const { openAiError } = require("../errors");
const { authenticate, releaseStreamingBudget, reserveStreamingBudget, rpmAllowed } = require("../budget");
const { pushTrace } = require("../traces");
const { runCompletion } = require("../completion");
const { queueShadowComparison } = require("../shadow");

// Records a zero-token rejection trace and returns an error response.
function rejectWithTrace(reply, team, status, error) {
  pushTrace({ id: crypto.randomUUID(), teamId: team.id, route: team.policy, provider: null,
    promptTokens: 0, completionTokens: 0, costInr: 0, latencyMs: 0, cacheHit: false,
    fallback: false, status, createdAt: now() });
  return reply.code(status).send(error);
}

const allowedRoles = new Set(["system", "user", "assistant", "tool"]);

module.exports = async function chatRoutes(app) {
  app.decorateRequest("team", null);

  app.post("/v1/chat/completions", {
    preParsing: async (request, reply) => {
      const team = authenticate(request);
      if (!team) {
        return reply.code(401).send({ error: { message: "Invalid or missing API key", type: "authentication_error" } });
      }
      if (!rpmAllowed(team)) {
        return rejectWithTrace(reply, team, 429, {
          error: { message: "Requests per minute limit exceeded", type: "rate_limit_error", code: "rpm_exceeded" }
        });
      }
      request.team = team;
    }
  }, async (request, reply) => {
    const gatewayStarted = performance.now();
    const benchmarkTiming = EVAL_MODE && request.headers["x-tomato-benchmark"] === "true";
    const team = request.team;
    const body = request.body;

    if (!Array.isArray(body.messages) || !body.messages.length) {
      return rejectWithTrace(reply, team, 400, { error: { message: "messages must be a non-empty array", type: "invalid_request_error" } });
    }
    const invalidMessageIndex = body.messages.findIndex(message =>
      !message || typeof message !== "object" || Array.isArray(message) || !allowedRoles.has(message.role));
    if (invalidMessageIndex !== -1) {
      return rejectWithTrace(reply, team, 400, { error: {
        message: `messages[${invalidMessageIndex}].role is required and must be system, user, assistant, or tool`,
        type: "invalid_request_error",
        param: `messages[${invalidMessageIndex}].role`
      } });
    }
    const explicitMaxTokens = body.max_tokens !== undefined;
    const maxTokens = body.max_tokens === undefined ? 1024 : Number(body.max_tokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) {
      return rejectWithTrace(reply, team, 400, { error: { message: "max_tokens must be an integer from 1 to 8192", type: "invalid_request_error" } });
    }
    body.max_tokens = maxTokens;

    // Streaming requests reserve their worst-case budget before any provider call.
    let reservation = null;
    if (body.stream) {
      try {
        reservation = reserveStreamingBudget(team, body, explicitMaxTokens);
      } catch (error) {
        return rejectWithTrace(reply, team, error.status || 500, openAiError(error));
      }
    }

    const raw = reply.raw;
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
      return raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };
    // Hands the response over to Node's ServerResponse for incremental SSE writes.
    const beginStream = providerName => {
      streamStarted = true;
      reply.hijack();
      raw.writeHead(200, streamHeaders(providerName));
    };

    try {
      const completion = await runCompletion(request, team, body, {
        reservation,
        explicitMaxTokens,
        completionId,
        onDelta: body.stream ? async (delta, provider) => {
          if (raw.destroyed) return;
          if (!streamStarted) {
            if (body.model === "auto" || !body.model) streamModel = provider.model;
            beginStream(provider.name);
            if (!writeStreamChunk({ role: "assistant" })) {
              await new Promise(resolve => raw.once("drain", resolve));
            }
          }
          if (!writeStreamChunk(delta)) await new Promise(resolve => raw.once("drain", resolve));
        } : undefined
      });
      queueShadowComparison(team, body, completion);
      if (!body.stream) {
        return reply
          .header("x-tomato-provider", completion.provider)
          .header("x-tomato-cache-hit", String(completion.cacheHit))
          .code(200)
          .send(completion.result);
      }

      const result = completion.result;
      const hadProviderDeltas = streamStarted;
      if (!streamStarted) {
        streamModel = result.model;
        beginStream(completion.provider);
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
        raw.write(`data: ${JSON.stringify({
          id: completionId, object: "chat.completion.chunk", created: result.created, model: result.model,
          choices: [], usage: result.usage
        })}\n\n`);
      }
      raw.write("data: [DONE]\n\n");
      if (benchmarkTiming) {
        const gatewayOverheadMs = Math.max(0,
          performance.now() - gatewayStarted - completion.providerElapsedMs + completion.streamForwardingMs);
        raw.addTrailers({
          "x-tomato-provider-time-ms": completion.providerElapsedMs.toFixed(3),
          "x-tomato-stream-forwarding-ms": completion.streamForwardingMs.toFixed(3),
          "x-tomato-gateway-overhead-ms": gatewayOverheadMs.toFixed(3)
        });
      }
      raw.end();
    } catch (error) {
      releaseStreamingBudget(team.id, reservation);
      if (streamStarted) {
        if (!raw.destroyed) {
          raw.write(`data: ${JSON.stringify(openAiError(error))}\n\n`);
          raw.write("data: [DONE]\n\n");
          raw.end();
        }
        return;
      }
      return reply.code(error.status || 500).send(openAiError(error));
    }
  });
};
