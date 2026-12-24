#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { performance } from "node:perf_hooks";
import { z } from "zod";

const platformUrl = (process.env.TOMATO_PLATFORM_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const adminToken = process.env.TOMATO_ADMIN_TOKEN;
const logLevel = process.env.TOMATO_MCP_LOG_LEVEL || "info";
const logLevels = { off: 0, info: 1, debug: 2 };

if (!(logLevel in logLevels)) {
  console.error("TOMATO_MCP_LOG_LEVEL must be off, info, or debug.");
  process.exit(1);
}

if (!adminToken) {
  console.error("TOMATO_ADMIN_TOKEN is required to start the Tomato platform MCP server.");
  process.exit(1);
}

function logTraffic(event, details = {}, level = "info") {
  if (logLevels[level] > logLevels[logLevel]) return;
  const record = {
    timestamp: new Date().toISOString(),
    component: "tomato-mcp",
    level,
    event,
    ...details
  };
  const serialized = JSON.stringify(record).split(adminToken).join("[REDACTED_SECRET]");
  console.error(serialized);
}

function safeErrorMessage(error) {
  return String(error && error.message || "Unknown error")
    .split(adminToken).join("[REDACTED_SECRET]")
    .slice(0, 1000);
}

async function getDailySpend(date, requestId) {
  const query = date ? `?date=${encodeURIComponent(date)}` : "";
  const started = performance.now();
  logTraffic("platform_request_started", {
    request_id: requestId,
    method: "GET",
    endpoint: "/api/analytics/spend",
    date: date || "yesterday-UTC"
  });
  try {
    const response = await fetch(`${platformUrl}/api/analytics/spend${query}`, {
      headers: { "x-admin-token": adminToken },
      signal: AbortSignal.timeout(10000)
    });
    const data = await response.json().catch(() => null);
    logTraffic("platform_response_received", {
      request_id: requestId,
      status: response.status,
      duration_ms: Number((performance.now() - started).toFixed(2)),
      team_count: data && Array.isArray(data.teams) ? data.teams.length : null,
      total_spend_inr: data && Number.isFinite(data.total_spend_inr) ? data.total_spend_inr : null
    });
    if (logLevel === "debug") {
      logTraffic("platform_response_body", { request_id: requestId, body: data }, "debug");
    }
    if (!response.ok) {
      const message = data && data.error ? data.error : `Platform returned HTTP ${response.status}`;
      throw new Error(message);
    }
    if (!data || !Array.isArray(data.teams)) {
      throw new Error("Platform returned an invalid spend report.");
    }
    return data;
  } catch (error) {
    logTraffic("platform_request_failed", {
      request_id: requestId,
      duration_ms: Number((performance.now() - started).toFixed(2)),
      error: safeErrorMessage(error)
    });
    throw error;
  }
}

function toolResult(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value
  };
}

async function handleToolCall(name, args, extra, handler) {
  const started = performance.now();
  const requestId = extra && extra.requestId;
  const inputSummary = {
    date: args.date || "yesterday-UTC",
    ...(args.team_name ? { team_name: args.team_name } : {})
  };
  logTraffic("tool_call_started", {
    request_id: requestId,
    tool: name,
    ...inputSummary
  });
  if (logLevel === "debug") {
    logTraffic("tool_request_arguments", { request_id: requestId, tool: name, arguments: args }, "debug");
  }
  try {
    const result = await handler(args, requestId);
    const isError = Boolean(result.isError);
    logTraffic(isError ? "tool_call_failed" : "tool_call_completed", {
      request_id: requestId,
      tool: name,
      duration_ms: Number((performance.now() - started).toFixed(2)),
      is_error: isError
    });
    if (logLevel === "debug") {
      logTraffic("tool_response_body", {
        request_id: requestId,
        tool: name,
        body: result.structuredContent || result.content
      }, "debug");
    }
    return result;
  } catch (error) {
    const message = safeErrorMessage(error);
    logTraffic("tool_call_failed", {
      request_id: requestId,
      tool: name,
      duration_ms: Number((performance.now() - started).toFixed(2)),
      error: message
    });
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

const server = new McpServer({ name: "tomato-ai-platform", version: "1.0.0" });

server.registerTool("get_top_spending_team", {
  description: "Find the team with the highest recorded LLM spend for a UTC date. Defaults to yesterday UTC.",
  inputSchema: {
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
      .describe("UTC calendar date in YYYY-MM-DD format; omit to use yesterday.")
  }
}, (args, extra) => handleToolCall("get_top_spending_team", args, extra, async ({ date }, requestId) => {
    const report = await getDailySpend(date, requestId);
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
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
      .describe("UTC calendar date in YYYY-MM-DD format; omit to use yesterday."),
    team_name: z.string().trim().min(1).optional()
      .describe("Optional exact team name to filter the results.")
  }
}, (args, extra) => handleToolCall("get_team_spend", args, extra, async ({ date, team_name: teamName }, requestId) => {
    const report = await getDailySpend(date, requestId);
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

const transport = new StdioServerTransport();
server.connect(transport)
  .then(() => logTraffic("server_connected", {
    transport: "stdio",
    tools: ["get_top_spending_team", "get_team_spend"]
  }))
  .catch(error => {
    logTraffic("server_connection_failed", { error: safeErrorMessage(error) });
    process.exitCode = 1;
  });
