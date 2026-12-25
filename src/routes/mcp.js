"use strict";

const { db } = require("../db");
const { authenticate, rpmAllowed } = require("../budget");

const allowedOrigins = new Set((process.env.TOMATO_MCP_ALLOWED_ORIGINS || "")
  .split(",").map(origin => origin.trim()).filter(Boolean));

function originAllowed(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  return allowedOrigins.has(origin);
}

function dateRange(date) {
  const value = date || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new Error("date must be a valid YYYY-MM-DD date in UTC");
  }
  const start = `${value}T00:00:00.000Z`;
  return { date: value, start, end: new Date(parsed + 86400000).toISOString() };
}

function createTeamMcpServer(team, McpServer, z) {
  const server = new McpServer({ name: "tomato-ai-platform", version: "1.0.0" });
  const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional().describe("UTC calendar date in YYYY-MM-DD format; defaults to yesterday.");

  server.registerTool("get_my_team_spend", {
    description: "Get the authenticated API key owner's team spend and request count for a UTC date. Only this team is visible.",
    inputSchema: { date: dateSchema }
  }, async ({ date }) => {
    const range = dateRange(date);
    const summary = db.prepare(`SELECT COALESCE(SUM(cost_inr), 0) AS spend_inr, COUNT(*) AS request_count
      FROM traces WHERE team_id = ? AND created_at >= ? AND created_at < ?`)
      .get(team.id, range.start, range.end);
    const result = {
      date: range.date,
      timezone: "UTC",
      currency: "INR",
      team_name: team.name,
      spend_inr: summary.spend_inr,
      request_count: summary.request_count
    };
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  server.registerTool("get_my_recent_requests", {
    description: "List recent request metadata for the authenticated API key owner's team. Prompts and message contents are never returned.",
    inputSchema: {
      limit: z.number().int().min(1).max(50).default(10)
        .describe("Maximum number of recent requests to return, from 1 to 50.")
    }
  }, async ({ limit }) => {
    const traces = db.prepare(`SELECT provider, route, prompt_tokens, completion_tokens, embedding_tokens,
      cost_inr, latency_ms, cache_hit, fallback, status, created_at
      FROM traces WHERE team_id = ? ORDER BY created_at DESC LIMIT ?`).all(team.id, limit);
    const result = { team_name: team.name, requests: traces };
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result };
  });

  return server;
}

function sendMethodNotAllowed(reply) {
  return reply.code(405).type("application/json").send({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null
  });
}

module.exports = async function remoteMcpRoutes(app) {
  const [{ McpServer }, { StreamableHTTPServerTransport }, { z }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"),
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    import("zod")
  ]);

  app.decorateRequest("mcpTeam", null);

  const authenticateRequest = async (request, reply) => {
    if (!originAllowed(request)) return reply.code(403).send({ error: "Origin not allowed" });
    const team = authenticate(request);
    if (!team) {
      reply.header("www-authenticate", 'Bearer realm="tomato-mcp"');
      return reply.code(401).send({ error: "A valid team API key is required" });
    }
    if (!rpmAllowed(team)) {
      reply.header("retry-after", "60");
      return reply.code(429).send({ error: "Requests per minute limit exceeded" });
    }
    request.mcpTeam = team;
  };

  app.post("/mcp", { onRequest: authenticateRequest }, async (request, reply) => {
    const server = createTeamMcpServer(request.mcpTeam, McpServer, z);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      reply.hijack();
      reply.raw.once("close", () => {
        transport.close().catch(error => app.log.error({ err: error }, "Remote MCP transport close failed"));
        server.close().catch(error => app.log.error({ err: error }, "Remote MCP server close failed"));
      });
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      app.log.error({ err: error }, "Remote MCP request failed");
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null
        }));
      } else if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
  });

  app.get("/mcp", { onRequest: authenticateRequest }, async (request, reply) => sendMethodNotAllowed(reply));
  app.delete("/mcp", { onRequest: authenticateRequest }, async (request, reply) => sendMethodNotAllowed(reply));
};
