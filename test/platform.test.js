const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("eval hooks, gateway, policies, streaming, and reference agent work end to end", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-platform-"));
  const child = spawn(process.execPath, ["--experimental-sqlite", path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: "0", TOMATO_DATA_DIR: dataDir, TOMATO_EVAL_MODE: "true", TOMATO_ADMIN_TOKEN: "test-admin" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let startupError = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { startupError += chunk.toString(); });
  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Server startup timed out: ${output}\n${startupError}`)), 8000);
      const inspect = () => {
        const match = /listening on :(\d+)/.exec(output);
        if (match) {
          clearTimeout(deadline);
          resolve(`http://127.0.0.1:${match[1]}`);
        } else if (child.exitCode !== null) {
          clearTimeout(deadline);
          reject(new Error(`Server exited during startup: ${output}\n${startupError}`));
        }
      };
      child.stdout.on("data", inspect);
      child.on("exit", inspect);
      inspect();
    });
    const json = async (url, options) => {
      const response = await fetch(`${baseUrl}${url}`, options);
      return { status: response.status, body: await response.json(), response };
    };
    const providers = await json("/api/eval/providers");
    assert.deepEqual(providers.body.providers, ["gemini", "groq", "local"]);
    const created = await json("/api/eval/team", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ rpm: 100, budget_inr: 100, blocked_topics: ["banned-subject"] })
    });
    assert.equal(created.status, 201);
    const key = created.body.api_key;
    const auth = { authorization: `Bearer ${key}`, "content-type": "application/json" };
    const adminHeaders = { "content-type": "application/json", "x-admin-token": "test-admin" };
    const requestBody = { model: "auto", messages: [{ role: "user", content: "Summarize my refund options" }], temperature: 0 };
    const invalidMessage = await json("/v1/chat/completions", {
      method: "POST", headers: auth, body: JSON.stringify({ model: "auto", messages: [{ content: "missing role" }] })
    });
    assert.equal(invalidMessage.status, 400);
    assert.equal(invalidMessage.body.error.param, "messages[0].role");
    const chaos = await json("/v1/chat/completions", {
      method: "POST", headers: { ...auth, "x-tomato-chaos": "fail-provider=local" }, body: JSON.stringify(requestBody)
    });
    assert.equal(chaos.status, 200);
    assert.equal(chaos.body.object, "chat.completion");
    assert.equal(chaos.body.choices[0].message.role, "assistant");
    const explicitLocal = await json("/v1/chat/completions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ model: "local", messages: [{ role: "user", content: "Use the local provider." }] })
    });
    assert.equal(explicitLocal.status, 200);
    assert.equal(explicitLocal.response.headers.get("x-tomato-provider"), "local");
    assert.equal(explicitLocal.body.model, "tomato-local");

    const cached = await json("/v1/chat/completions", { method: "POST", headers: auth, body: JSON.stringify(requestBody) });
    assert.equal(cached.status, 200);
    assert.equal(cached.body.usage.total_tokens, 0);
    const streamResponse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ ...requestBody, stream: true, messages: [{ role: "user", content: "Stream this response" }] })
    });
    const streamText = await streamResponse.text();
    assert.equal(streamResponse.status, 200, streamText);
    assert.match(streamText, /data: \[DONE\]/);
    const structured = await json("/v1/chat/completions", {
      method: "POST", headers: auth,
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "Return details" }],
        response_format: { type: "json_schema", json_schema: { name: "details", schema: {
          type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"]
        } } } })
    });
    assert.equal(structured.status, 200);
    assert.equal(JSON.parse(structured.body.choices[0].message.content).ok, false);

    const blocked = await json("/v1/chat/completions", {
      method: "POST", headers: auth, body: JSON.stringify({ ...requestBody, messages: [{ role: "user", content: "Please discuss banned-subject" }] })
    });
    assert.equal(blocked.status, 400);
    const emptyTokenBudget = await json("/api/eval/team", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token_budget: 1 })
    });
    const overTokens = await json("/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${emptyTokenBudget.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "This should exceed the token limit" }] })
    });
    assert.equal(overTokens.status, 429);
    const streamBudgetTeam = await json("/api/teams", {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ name: "stream-budget-test", token_budget: 100, budget_inr: 100 })
    });
    const rejectedStream = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${streamBudgetTeam.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, max_tokens: 1024,
        messages: [{ role: "user", content: "reserve budget" }] })
    });
    assert.equal(rejectedStream.status, 429);

    const emptyBudget = await json("/api/eval/team", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ budget_inr: 0 })
    });
    const overBudget = await json("/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${emptyBudget.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "This should exceed zero budget" }] })
    });
    assert.equal(overBudget.status, 429);

    const limitedTeam = await json("/api/teams", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ name: "rpm-test", rpm: 1 })
    });
    assert.equal(limitedTeam.status, 201, JSON.stringify(limitedTeam.body.error || limitedTeam.body));
    const limitedHeaders = { authorization: `Bearer ${limitedTeam.body.api_key}`, "content-type": "application/json" };
    const limitedBody = { model: "auto", messages: [{ role: "user", content: "One request is allowed." }] };
    const limitedFirst = await json("/v1/chat/completions", {
      method: "POST", headers: limitedHeaders, body: JSON.stringify(limitedBody)
    });
    assert.equal(limitedFirst.status, 200, JSON.stringify(limitedFirst.body.error));
    assert.equal((await json("/v1/chat/completions", {
      method: "POST", headers: limitedHeaders, body: JSON.stringify(limitedBody)
    })).status, 429);
    const additionalKey = await json(`/api/teams/${limitedTeam.body.id}/keys`, {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ label: "separate-rpm-window" })
    });
    assert.equal((await json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${additionalKey.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify(limitedBody)
    })).status, 200, "RPM is tracked independently for each API key");
    const listedKeys = await json(`/api/teams/${limitedTeam.body.id}/keys`, { headers: adminHeaders });
    assert.equal(listedKeys.body.keys.length, 2);
    assert.ok(listedKeys.body.keys.every(apiKey => !("key_hash" in apiKey)));
    const additionalKeyRecord = listedKeys.body.keys.find(apiKey => apiKey.label === "separate-rpm-window");
    const revokedKey = await json(`/api/teams/${limitedTeam.body.id}/keys/${additionalKeyRecord.id}`, {
      method: "DELETE", headers: adminHeaders
    });
    assert.equal(revokedKey.body.revoked, true);
    const revokedRequest = await json("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${additionalKey.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify(limitedBody)
    });
    assert.equal(revokedRequest.status, 401);
    const lastKey = await json(`/api/teams/${limitedTeam.body.id}/keys/${listedKeys.body.keys[0].id}`, {
      method: "DELETE", headers: adminHeaders
    });
    assert.equal(lastKey.status, 409);

    const limitedBudgetTeam = await json("/api/teams", {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ name: "limited-budget-test", token_budget: 45, budget_inr: 1 })
    });
    const budgetLimitedRequest = () => fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${limitedBudgetTeam.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", max_tokens: 5, messages: [{ role: "user", content: "hello" }] })
    });
    const budgetResults = await Promise.all([budgetLimitedRequest(), budgetLimitedRequest()]);
    assert.deepEqual(budgetResults.map(response => response.status).sort(), [200, 429]);

    const promptOne = await json("/api/prompts/refund", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ template: "Resolve {{topic}}" })
    });
    assert.equal(promptOne.status, 201, JSON.stringify(promptOne.body));
    const promoteOne = await json("/api/prompts/refund/versions/1/promote", {
      method: "POST", headers: adminHeaders
    });
    assert.equal(promoteOne.body.active_version, 1);
    const promptTwo = await json("/api/prompts/refund", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ template: "Carefully resolve {{topic}}" })
    });
    assert.equal(promptTwo.status, 201, JSON.stringify(promptTwo.body));
    assert.equal(promptOne.body.version, 1);
    assert.equal(promptTwo.body.version, 2);
    const activeAfterCandidate = await json("/api/prompts/refund/active", { headers: adminHeaders });
    assert.equal(activeAfterCandidate.body.prompt.version, 1, "creating a candidate must not unpromote production");
    const promoteTwo = await json("/api/prompts/refund/versions/2/promote", {
      method: "POST", headers: adminHeaders
    });
    assert.equal(promoteTwo.body.active_version, 2);
    const agent = await json("/api/agent/refund", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: key, order_id: "ORD-1001", prompt_name: "refund" })
    });
    assert.equal(agent.status, 200);
    assert.equal(agent.body.order.refundable, true);
    assert.equal(agent.body.prompt_version, 2);
    const dataset = await json("/api/evals/datasets", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ name: "smoke", cases: [{ input: "Refund", expected: "help" }] })
    });
    const run = await json("/api/evals/runs", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ dataset_id: dataset.body.id, prompt_name: "refund" })
    });
    assert.equal(run.status, 202);
    let runs;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      runs = await json("/api/evals/runs", { headers: { "x-admin-token": "test-admin" } });
      if (runs.body.runs[0].status !== "queued") break;
    }
    assert.equal(runs.body.runs[0].status, "completed");
    assert.equal(runs.body.runs[0].results.length, 4);
    assert.ok(runs.body.runs[0].results.every(result =>
      Number.isFinite(result.accuracy) && Array.isArray(result.cases) && result.cases.length === 1));
    let traces;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      traces = await json("/api/traces", { headers: { "x-admin-token": "test-admin" } });
      if (traces.body.traces.some(trace => trace.fallback === 1)) break;
    }
    assert.ok(traces.body.traces.some(trace => trace.fallback === 1));
    const metrics = await json("/api/metrics", { headers: { "x-admin-token": "test-admin" } });
    assert.equal(typeof metrics.body.p50_latency_ms, "number");
    assert.equal(typeof metrics.body.p95_latency_ms, "number");
    assert.ok(Array.isArray(metrics.body.teams));
    const utcDate = new Date().toISOString().slice(0, 10);
    const dailySpend = await json(`/api/analytics/spend?date=${utcDate}`, {
      headers: { "x-admin-token": "test-admin" }
    });
    assert.equal(dailySpend.status, 200);
    assert.equal(dailySpend.body.date, utcDate);
    assert.equal(dailySpend.body.timezone, "UTC");
    assert.ok(Array.isArray(dailySpend.body.teams));
    assert.ok(dailySpend.body.teams.some(team => team.name === "eval-team"));
    const unauthenticatedSpend = await json(`/api/analytics/spend?date=${utcDate}`);
    assert.equal(unauthenticatedSpend.status, 401);
    const defaultDailySpend = await json("/api/analytics/spend", {
      headers: { "x-admin-token": "test-admin" }
    });
    assert.equal(defaultDailySpend.body.date, new Date(Date.now() - 86400000).toISOString().slice(0, 10));
    const invalidSpendDate = await json("/api/analytics/spend?date=2026-02-30", {
      headers: { "x-admin-token": "test-admin" }
    });
    assert.equal(invalidSpendDate.status, 400);
    assert.match(startupError, /"reason":"explicit_local_model"/);
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(resolve, 2000).unref();
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
