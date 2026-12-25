"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("remote MCP uses Streamable HTTP with admin-wide spend access", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-remote-mcp-"));
  const child = spawn(process.execPath, ["--experimental-sqlite", path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: "0",
      TOMATO_DATA_DIR: dataDir,
      TOMATO_EVAL_MODE: "true",
      TOMATO_ADMIN_TOKEN: "remote-mcp-test-admin",
      GEMINI_API_KEY: "",
      GROQ_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { errors += chunk.toString(); });
  let client;
  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Server startup timed out: ${output}\n${errors}`)), 8000);
      const inspect = () => {
        const match = /listening on :(\d+)/.exec(output);
        if (match) {
          clearTimeout(deadline);
          resolve(`http://127.0.0.1:${match[1]}`);
        } else if (child.exitCode !== null) {
          clearTimeout(deadline);
          reject(new Error(`Server exited during startup: ${output}\n${errors}`));
        }
      };
      child.stdout.on("data", inspect);
      child.once("exit", inspect);
      inspect();
    });

    const firstTeamResponse = await fetch(`${baseUrl}/api/eval/team`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Remote MCP Team A", rpm: 100 })
    });
    const firstTeam = await firstTeamResponse.json();
    assert.equal(firstTeamResponse.status, 201);
    const secondTeamResponse = await fetch(`${baseUrl}/api/eval/team`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Remote MCP Team B", rpm: 100 })
    });
    const secondTeam = await secondTeamResponse.json();
    assert.equal(secondTeamResponse.status, 201);

    for (const apiKey of [firstTeam.api_key, secondTeam.api_key]) {
      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "local",
          messages: [{ role: "user", content: "Create a trace for remote MCP scope testing." }]
        })
      });
      assert.equal(response.status, 200);
    }

    const unauthorized = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    });
    assert.equal(unauthorized.status, 401);

    const rejectedOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer remote-mcp-test-admin",
        "content-type": "application/json",
        origin: new URL(baseUrl).origin
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    });
    assert.equal(rejectedOrigin.status, 403);

    const teamKeyDenied = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${firstTeam.api_key}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    });
    assert.equal(teamKeyDenied.status, 401);

    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: "Bearer remote-mcp-test-admin" } }
    });
    client = new Client({ name: "tomato-remote-mcp-test", version: "1.0.0" });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [
      "get_team_spend",
      "get_top_spending_team"
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const spend = await client.callTool({ name: "get_team_spend", arguments: { date: today } });
    assert.equal(spend.structuredContent.request_count, 2);
    assert.equal(spend.structuredContent.teams.length, 2);
    assert.deepEqual(spend.structuredContent.teams.map(team => team.name).sort(), [
      "Remote MCP Team A",
      "Remote MCP Team B"
    ]);
    assert.ok(spend.structuredContent.total_spend_inr > 0);

    const filteredSpend = await client.callTool({
      name: "get_team_spend",
      arguments: { date: today, team_name: "Remote MCP Team A" }
    });
    assert.equal(filteredSpend.structuredContent.request_count, 1);
    assert.deepEqual(filteredSpend.structuredContent.teams.map(team => team.name), ["Remote MCP Team A"]);

    const topTeam = await client.callTool({ name: "get_top_spending_team", arguments: { date: today } });
    assert.ok(["Remote MCP Team A", "Remote MCP Team B"].includes(
      topTeam.structuredContent.top_spending_team.name
    ));
    assert.equal(topTeam.structuredContent.request_count, 2);
    assert.match(errors, /"event":"remote_mcp_request_authenticated"/);
    assert.match(errors, /"event":"remote_mcp_tool_completed"/);
    assert.match(errors, /"tool":"get_team_spend"/);
    assert.doesNotMatch(errors, /Create a trace for remote MCP scope testing/);
    assert.doesNotMatch(errors, new RegExp(firstTeam.api_key));
  } finally {
    if (client) await client.close();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolve => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", resolve);
        setTimeout(resolve, 2000).unref();
      });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
