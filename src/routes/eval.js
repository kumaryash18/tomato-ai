"use strict";

/**
 * Evaluation-mode bootstrap routes (registered only when TOMATO_EVAL_MODE=true).
 * These are intentionally unauthenticated so the eval harness can provision teams.
 */

const { providers } = require("../config");
const { createTeam } = require("../teams");

module.exports = async function evalRoutes(app) {
  app.post("/api/eval/team", async (request, reply) => {
    const body = request.body;
    const created = createTeam(body.name || "eval-team", body);
    return reply.code(201).send({ api_key: created.api_key });
  });

  app.get("/api/eval/providers", async () => ({
    providers: providers.filter(p => p.name !== "local-safe").map(p => p.name)
  }));
};
