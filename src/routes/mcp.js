"use strict";

const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { ADMIN_TOKEN } = require("../config");
const { db } = require("../db");
const { logProviderEvent } = require("../privacy");

function logRemoteMcp(event, details) {
  logProviderEvent(`remote_mcp_${event}`, { component: "remote_mcp", ...details });
}

async function runLoggedTool(requestId, tool, handler) {
  const started = performance.now();
  const details = { request_id: requestId, access_scope: "admin", tool };
  logRemoteMcp("tool_started", details);
  try {
    const result = await handler();
    logRemoteMcp("tool_completed", {
      ...details,
      duration_ms: Number((performance.now() - started).toFixed(2))
    });
    return result;
  } catch (error) {
    logRemoteMcp("tool_failed", {
      ...details,
      duration_ms: Number((performance.now() - started).toFixed(2)),
      error_type: error.name
    });
    throw error;
  }
}

const allowedOrigins = new Set((process.env.TOMATO_MCP_ALLOWED_ORIGINS || "")
  .split(",").map(origin => origin.trim()).filter(Boolean));

function hasAdminAccess(request) {
  const authorization = request.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!ADMIN_TOKEN || !match) return false;
  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(ADMIN_TOKEN);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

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

function dailySpend(date) {
  const value = date || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new Error("date must be a valid YYYY-MM-DD date in UTC");
  }
  const startUtc = `${value}T00:00:00.000Z`;
  const endUtc = new Date(parsed + 86400000).toISOString();
  const teams = db.prepare(`SELECT t.id AS team_id, t.name,
    COALESCE(SUM(tr.cost_inr), 0) AS spend_inr, COUNT(tr.id) AS request_count
    FROM teams t LEFT JOIN traces tr ON tr.team_id = t.id
      AND tr.created_at >= ? AND tr.created_at < ?
    GROUP BY t.id
    HAVING COUNT(tr.id) > 0
    ORDER BY spend_inr DESC, t.name COLLATE NOCASE ASC`).all(startUtc, endUtc);
  return {
    date: value,
    timezone: "UTC",
    currency: "INR",
    total_spend_inr: teams.reduce((sum, team) => sum + team.spend_inr, 0),
    request_count: teams.reduce((sum, team) => sum + team.request_count, 0),
    top_spending_team: teams[0] || null,
    teams
  };
}

function toolResult(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value
  };
}

function createAdminMcpServer(McpServer, z) {
  const server = new McpServer({ name: "tomato-ai-platform", version: "1.0.0" });
  const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional().describe("UTC calendar date in YYYY-MM-DD format; defaults to yesterday.");

  server.registerTool("get_top_spending_team", {
    description: "Find the team with the highest recorded LLM spend for a UTC date. Defaults to yesterday UTC.",
    inputSchema: { date: dateSchema }
  }, async ({ date }, extra) => runLoggedTool(extra.requestId, "get_top_spending_team", async () => {
    const report = dailySpend(date);
    return toolResult({
      date: report.date,
      timezone: report.timezone,
      currency: report.currency,
      top_spending_team: report.top_spending_team,
      request_count: report.request_count
    });
  }));

  server.registerTool("get_team_spend", {
    description: "List per-team recorded LLM spend and request counts for a UTC date, ordered by spend. Defaults to yesterday UTC.",
    inputSchema: {
      date: dateSchema,
      team_name: z.string().trim().min(1).optional()
        .describe("Optional exact team name to filter the results.")
    }
  }, async ({ date, team_name: teamName }, extra) =>
    runLoggedTool(extra.requestId, "get_team_spend", async () => {
      const report = dailySpend(date);
      const teams = teamName
        ? report.teams.filter(team => team.name.toLowerCase() === teamName.toLowerCase())
        : report.teams;
      return toolResult({
        date: report.date,
        timezone: report.timezone,
        currency: report.currency,
        total_spend_inr: teams.reduce((sum, team) => sum + team.spend_inr, 0),
        request_count: teams.reduce((sum, team) => sum + team.request_count, 0),
        teams
      });
  }));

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

  const authenticateRequest = async (request, reply) => {
    const requestDetails = { request_id: request.id, method: request.method };
    if (!originAllowed(request)) {
      logRemoteMcp("request_rejected", { ...requestDetails, reason: "origin_not_allowed" });
      return reply.code(403).send({ error: "Origin not allowed" });
    }
    if (!hasAdminAccess(request)) {
      logRemoteMcp("request_rejected", { ...requestDetails, reason: "invalid_admin_token" });
      reply.header("www-authenticate", 'Bearer realm="tomato-mcp"');
      return reply.code(401).send({ error: "A valid admin Bearer token is required" });
    }
    logRemoteMcp("request_authenticated", { ...requestDetails, access_scope: "admin" });
  };

  app.post("/mcp", { onRequest: authenticateRequest }, async (request, reply) => {
    const server = createAdminMcpServer(McpServer, z);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      reply.hijack();
      reply.raw.once("close", () => {
        transport.close().catch(error => logRemoteMcp("transport_close_failed", {
          request_id: request.id,
          access_scope: "admin",
          error_type: error.name
        }));
        server.close().catch(error => logRemoteMcp("server_close_failed", {
          request_id: request.id,
          access_scope: "admin",
          error_type: error.name
        }));
      });
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      logRemoteMcp("request_failed", {
        request_id: request.id,
        access_scope: "admin",
        error_type: error.name
      });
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
