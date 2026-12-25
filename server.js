"use strict";

/**
 * Tomato AI Platform entry point.
 *
 * Bootstraps configuration and SQLite, starts the trace persistence worker,
 * and serves the Fastify application. Business logic is split across `src/`:
 *   - src/config.js            environment and provider catalog
 *   - src/db.js                schema, migrations, prepared statements
 *   - src/utils.js / privacy.js shared helpers and PII detection/redaction
 *   - src/traces.js            async trace queue and worker lifecycle
 *   - src/cache.js             exact + semantic prompt cache
 *   - src/provider-router.js   policy routing and circuit breakers
 *   - src/provider-client.js   Gemini / OpenAI / local provider adapters
 *   - src/budget.js            auth, RPM limits, budget reservations
 *   - src/shadow.js            asynchronous shadow comparisons
 *   - src/completion.js        completion pipeline and eval runner
 *   - src/app.js / routes/     Fastify app and declarative HTTP routes
 */

const { PORT, providers } = require("./src/config");
const { db, closeDatabase } = require("./src/db");
const { now } = require("./src/utils");
const { detectPII, redact } = require("./src/privacy");
const { startTraceWorker, closeTraceWorker } = require("./src/traces");
const { vectorize, similarity } = require("./src/cache");
const { validateSchema } = require("./src/provider-client");
const { createApp } = require("./src/app");

function start() {
  // The worker closes the database and exits the process once pending traces are flushed.
  startTraceWorker(() => {
    db.close();
    process.exit(0);
  });

  let gatewayUrl = "";
  const app = createApp(() => gatewayUrl);
  app.listen({ port: PORT, host: "0.0.0.0" }).then(() => {
    gatewayUrl = `http://127.0.0.1:${app.server.address().port}`;
    console.log(`Tomato AI Platform listening on :${app.server.address().port}`);
    console.info(JSON.stringify({
      timestamp: now(),
      event: "provider_configuration",
      providers: providers.filter(provider => !provider.local)
        .map(provider => ({ name: provider.name, configured: Boolean(provider.apiKey) }))
    }));
  }).catch(error => {
    console.error(`${now()} startup failed: ${redact(error.message)}`);
    process.exit(1);
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      app.close().catch(error => {
        console.error(`${now()} shutdown failed: ${redact(error.message)}`);
      }).finally(() => closeTraceWorker());
    });
  }
  return app;
}

if (require.main === module) start();

// Re-exported for unit tests that exercise helpers directly.
module.exports = { detectPII, redact, vectorize, similarity, validateSchema, start, closeDatabase };
