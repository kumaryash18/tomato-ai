const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("MCP analytics tools report authenticated UTC spend data", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-mcp-"));
  const platform = spawn(process.execPath, ["--experimental-sqlite", path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: "0",
      TOMATO_DATA_DIR: dataDir,
      TOMATO_EVAL_MODE: "true",
      TOMATO_ADMIN_TOKEN: "mcp-test-admin",
      GEMINI_API_KEY: "",
      GROQ_API_KEY: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let errors = "";
  platform.stdout.on("data", chunk => { output += chunk.toString(); });
  platform.stderr.on("data", chunk => { errors += chunk.toString(); });
  let client;
  let transport;
  let mcpLogs = "";
  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Platform startup timed out: ${output}\n${errors}`)), 8000);
      const inspect = () => {
        const match = /listening on :(\d+)/.exec(output);
        if (match) {
          clearTimeout(deadline);
          resolve(`http://127.0.0.1:${match[1]}`);
        } else if (platform.exitCode !== null) {
          clearTimeout(deadline);
          reject(new Error(`Platform exited during startup: ${output}\n${errors}`));
        }
      };
      platform.stdout.on("data", inspect);
      platform.once("exit", inspect);
      inspect();
    });
    const teamResponse = await fetch(`${baseUrl}/api/eval/team`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "MCP Analytics Team" })
    });
    assert.equal(teamResponse.status, 201);
    const { api_key: apiKey } = await teamResponse.json();
    const completion = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "local",
        messages: [{ role: "user", content: "Check daily spend reporting." }]
      })
    });
    assert.equal(completion.status, 200);

    const today = new Date().toISOString().slice(0, 10);
    for (let attempt = 0; attempt < 30; attempt++) {
      const reportResponse = await fetch(`${baseUrl}/api/analytics/spend?date=${today}`, {
        headers: { "x-admin-token": "mcp-test-admin" }
      });
      const report = await reportResponse.json();
      if (report.teams.some(team => team.name === "MCP Analytics Team")) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "mcp-server.mjs")],
      env: {
        ...process.env,
        TOMATO_PLATFORM_URL: baseUrl,
        TOMATO_ADMIN_TOKEN: "mcp-test-admin",
        TOMATO_MCP_LOG_LEVEL: "debug"
      },
      stderr: "pipe"
    });
    transport.stderr.on("data", chunk => { mcpLogs += chunk.toString(); });
    client = new Client({ name: "tomato-mcp-test-client", version: "1.0.0" });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [
      "get_team_spend",
      "get_top_spending_team"
    ]);

    const topResult = await client.callTool({
      name: "get_top_spending_team",
      arguments: { date: today }
    });
    assert.equal(topResult.isError, undefined);
    const top = topResult.structuredContent;
    assert.equal(top.date, today);
    assert.equal(top.timezone, "UTC");
    assert.equal(top.currency, "INR");
    assert.equal(top.top_spending_team.name, "MCP Analytics Team");
    assert.ok(top.top_spending_team.spend_inr > 0);

    const teamResult = await client.callTool({
      name: "get_team_spend",
      arguments: { date: today, team_name: "mcp analytics team" }
    });
    assert.equal(teamResult.structuredContent.teams.length, 1);
    assert.equal(teamResult.structuredContent.teams[0].name, "MCP Analytics Team");
    assert.equal(teamResult.structuredContent.request_count, 1);

    const yesterday = await client.callTool({
      name: "get_top_spending_team",
      arguments: {}
    });
    assert.equal(yesterday.structuredContent.date,
      new Date(Date.now() - 86400000).toISOString().slice(0, 10));
    assert.match(mcpLogs, /"event":"tool_call_started"/);
    assert.match(mcpLogs, /"event":"platform_request_started"/);
    assert.match(mcpLogs, /"event":"platform_response_received"/);
    assert.match(mcpLogs, /"event":"tool_response_body"/);
    assert.doesNotMatch(mcpLogs, /mcp-test-admin/);
  } finally {
    if (client) await client.close();
    else if (transport) await transport.close();
    if (platform.exitCode === null) {
      platform.kill("SIGTERM");
      await new Promise(resolve => {
        if (platform.exitCode !== null) return resolve();
        platform.once("exit", resolve);
        setTimeout(resolve, 2000).unref();
      });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
