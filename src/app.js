"use strict";

/**
 * Fastify application factory.
 * Registers the OpenAI-compatible chat endpoint, the refund reference agent,
 * optional eval-mode hooks, and the admin API as encapsulated plugins.
 */

const fs = require("node:fs");
const path = require("node:path");
const Fastify = require("fastify");
const { ADMIN_TOKEN, EVAL_MODE, MAX_BODY_BYTES } = require("./config");
const { installErrorHandling } = require("./errors");
const chatRoutes = require("./routes/chat");
const agentRoutes = require("./routes/agent");
const evalRoutes = require("./routes/eval");
const adminRoutes = require("./routes/admin");
const remoteMcpRoutes = require("./routes/mcp");

function createApp(getGatewayUrl) {
  const app = Fastify({ bodyLimit: MAX_BODY_BYTES });
  installErrorHandling(app);
  app.decorate("getGatewayUrl", getGatewayUrl);

  // Admin authentication runs before body parsing for every /api/ route, except
  // the eval bootstrap hooks and the refund agent (which uses a platform API key).
  app.addHook("onRequest", (request, reply, done) => {
    const pathname = request.url.split("?")[0];
    const isEvalBootstrap = EVAL_MODE &&
      (pathname === "/api/eval/team" || pathname === "/api/eval/providers");
    if (pathname.startsWith("/api/") && pathname !== "/api/agent/refund" && !isEvalBootstrap) {
      if (!ADMIN_TOKEN || (request.headers["x-admin-token"] || "") !== ADMIN_TOKEN) {
        return reply.code(401).send({ error: { message: "Invalid admin token", type: "authentication_error" } });
      }
    }
    done();
  });

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/favicon.svg", async (request, reply) => {
    const icon = fs.readFileSync(path.join(__dirname, "..", "public", "favicon.svg"));
    return reply.type("image/svg+xml").send(icon);
  });
  app.get("/", async (request, reply) => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"));
    return reply.type("text/html; charset=utf-8").send(html);
  });

  app.register(chatRoutes);
  app.register(agentRoutes);
  if (EVAL_MODE) app.register(evalRoutes);
  app.register(adminRoutes);
  app.register(remoteMcpRoutes);
  return app;
}

module.exports = { createApp };
