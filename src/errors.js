"use strict";

/**
 * Shared HTTP error handling for the Fastify app.
 * Maps thrown errors and Fastify body-parsing failures to the gateway's
 * OpenAI-compatible error envelope, and keeps 404 responses consistent.
 */

const { redact } = require("./privacy");
const { now } = require("./utils");

function openAiError(error) {
  const type = error.status === 429 ? "rate_limit_error"
    : error.status >= 500 ? "server_error"
      : error.status === 401 ? "authentication_error" : "invalid_request_error";
  return { error: { message: error.message, type, code: error.code || null } };
}

// Parses JSON bodies regardless of content-type, matching the original gateway behavior.
function parseJsonBody(request, body, done) {
  if (!body) return done(null, {});
  try {
    done(null, JSON.parse(body));
  } catch {
    done(Object.assign(new Error("Request body must be valid JSON"), { status: 400 }));
  }
}

function installErrorHandling(app) {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string" }, parseJsonBody);

  // Fastify skips the content-type parser for bodyless requests; routes expect `{}`.
  app.addHook("preValidation", async request => {
    if (request.body === undefined) request.body = {};
  });

  app.setErrorHandler((error, request, reply) => {
    // Streamed responses are already owned by raw ServerResponse after hijack.
    if (reply.raw.headersSent) {
      if (!reply.raw.writableEnded) reply.raw.end();
      return;
    }
    if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      error = Object.assign(new Error("Request body exceeds 2 MB"), { status: 413 });
    } else if (error.code === "FST_ERR_CTP_INVALID_JSON_BODY") {
      error = Object.assign(new Error("Request body must be valid JSON"), { status: 400 });
    }
    if (!error.status) console.error(`${now()} request failed: ${redact(error.message)}`);
    const status = error.status || 500;
    return reply.code(status).send(error.status ? openAiError(error) : { error: { message: "Internal server error" } });
  });

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?")[0];
    if (pathname.startsWith("/api/")) return reply.code(404).send({ error: "API route not found" });
    return reply.code(404).type("text/plain").send("Not found");
  });
}

module.exports = { openAiError, installErrorHandling };
