const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { data += chunk; });
    req.on("end", () => {
      try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

function listen(server) {
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise(resolve => {
    child.once("exit", resolve);
    setTimeout(resolve, 2000).unref();
  });
}

test("shadow traffic is opt-in, asynchronous, tool-isolated, and spend-capped", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-shadow-"));
  let candidateCalls = 0;
  let candidateFinished = false;
  let candidatePayload = null;
  const provider = http.createServer(async (req, res) => {
    const body = await readJson(req);
    if (req.url === "/v1/openai/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "Primary answer" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 3 }
      }));
      return;
    }
    if (req.url.endsWith(":generateContent")) {
      candidateCalls++;
      candidatePayload = body;
      setTimeout(() => {
        candidateFinished = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "Candidate alternative" }] } }],
          usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4 }
        }));
      }, 250);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const providerPort = await listen(provider);
  const child = spawn(process.execPath, ["--experimental-sqlite", path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: "0",
      TOMATO_DATA_DIR: dataDir,
      TOMATO_EVAL_MODE: "true",
      TOMATO_ADMIN_TOKEN: "shadow-admin",
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_BASE_URL: `http://127.0.0.1:${providerPort}/v1beta`,
      GEMINI_MODEL: "gemini-shadow-test",
      GROQ_API_KEY: "test-groq-key",
      GROQ_BASE_URL: `http://127.0.0.1:${providerPort}/v1/openai`,
      TOMATO_SHADOW_QUEUE_CAPACITY: "2",
      TOMATO_SHADOW_CONCURRENCY: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { errors += chunk.toString(); });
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
      child.on("exit", inspect);
      inspect();
    });
    const adminHeaders = { "content-type": "application/json", "x-admin-token": "shadow-admin" };
    const json = async (url, options = {}) => {
      const response = await fetch(`${baseUrl}${url}`, options);
      return { status: response.status, body: await response.json() };
    };
    const created = await json("/api/teams", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "shadow-test", policy: "fastest", budget_inr: 100, token_budget: 100000 })
    });
    assert.equal(created.status, 201);
    const teamId = created.body.id;
    const key = created.body.api_key;
    const invalidShadowConfig = await json(`/api/teams/${teamId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ shadow_enabled: true, shadow_sample_rate: 1 })
    });
    assert.equal(invalidShadowConfig.status, 400);
    const configured = await json(`/api/teams/${teamId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({
        shadow_enabled: true,
        shadow_sample_rate: 1,
        shadow_candidate: "gemini",
        shadow_budget_inr: 1
      })
    });
    assert.equal(configured.status, 200, JSON.stringify(configured.body));

    const primary = await json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        temperature: 0.7,
        messages: [{ role: "user", content: "Compare this answer for customer@example.com." }],
        tools: [{ type: "function", function: { name: "dangerous_action", parameters: { type: "object" } } }]
      })
    });
    assert.equal(primary.status, 200);
    assert.equal(primary.body.choices[0].message.content, "Primary answer");
    assert.equal(primary.body.provider, undefined);
    assert.equal(candidateFinished, false, "primary response must complete before candidate response");

    let shadow;
    for (let attempt = 0; attempt < 50; attempt++) {
      shadow = await json("/api/shadow?limit=10", { headers: { "x-admin-token": "shadow-admin" } });
      if (shadow.body.summary.completed) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(shadow.body.summary.completed, 1);
    assert.equal(shadow.body.summary.changed, 1);
    assert.equal(shadow.body.comparisons[0].primary_provider, "groq");
    assert.equal(shadow.body.comparisons[0].candidate_provider, "gemini");
    assert.equal(shadow.body.comparisons[0].primary_output, "Primary answer");
    assert.equal(shadow.body.comparisons[0].candidate_output, "Candidate alternative");
    assert.equal(shadow.body.comparisons[0].status, "completed");
    assert.ok(shadow.body.comparisons[0].primary_cost_inr > 0);
    assert.ok(shadow.body.comparisons[0].candidate_cost_inr > 0);
    assert.equal(candidateCalls, 1);
    assert.equal(candidatePayload.tools, undefined, "candidate requests must not receive executable tool definitions");
    assert.match(JSON.stringify(candidatePayload), /\[REDACTED_EMAIL\]/);
    assert.doesNotMatch(JSON.stringify(candidatePayload), /customer@example\.com/);

    const teamState = await json("/api/teams", { headers: { "x-admin-token": "shadow-admin" } });
    const updatedTeam = teamState.body.teams.find(team => team.id === teamId);
    await json(`/api/teams/${teamId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ shadow_budget_inr: updatedTeam.shadow_spent_inr })
    });
    await json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        temperature: 0.7,
        messages: [{ role: "user", content: "This shadow run should exceed the cap." }]
      })
    });
    for (let attempt = 0; attempt < 50; attempt++) {
      shadow = await json("/api/shadow?limit=10", { headers: { "x-admin-token": "shadow-admin" } });
      if (shadow.body.comparisons.some(item => item.status === "skipped_budget")) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(shadow.body.comparisons.some(item => item.status === "skipped_budget"));
    assert.equal(candidateCalls, 1, "spend cap prevents candidate provider calls");
  } finally {
    await stop(child);
    await new Promise(resolve => provider.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
