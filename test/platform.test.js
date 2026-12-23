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

    const cached = await json("/v1/chat/completions", { method: "POST", headers: auth, body: JSON.stringify(requestBody) });
    assert.equal(cached.status, 200);
    assert.equal(cached.body.usage.total_tokens, 0);
    const streamResponse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ ...requestBody, stream: true, messages: [{ role: "user", content: "Stream this response" }] })
    });
    assert.equal(streamResponse.status, 200);
    assert.match(await streamResponse.text(), /data: \[DONE\]/);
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
    const agent = await json("/api/agent/refund", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: key, order_id: "ORD-1001" })
    });
    assert.equal(agent.status, 200);
    assert.equal(agent.body.order.refundable, true);

    const emptyTokenBudget = await json("/api/eval/team", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token_budget: 1 })
    });
    const overTokens = await json("/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${emptyTokenBudget.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "This should exceed the token limit" }] })
    });
    assert.equal(overTokens.status, 429);

    const emptyBudget = await json("/api/eval/team", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ budget_inr: 0 })
    });
    const overBudget = await json("/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${emptyBudget.body.api_key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "This should exceed zero budget" }] })
    });
    assert.equal(overBudget.status, 429);

    const adminHeaders = { "content-type": "application/json", "x-admin-token": "test-admin" };
    const promptOne = await json("/api/prompts/refund", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ template: "Resolve {{topic}}" })
    });
    assert.equal(promptOne.status, 201, JSON.stringify(promptOne.body));
    const promptTwo = await json("/api/prompts/refund", {
      method: "POST", headers: adminHeaders, body: JSON.stringify({ template: "Carefully resolve {{topic}}" })
    });
    assert.equal(promptTwo.status, 201, JSON.stringify(promptTwo.body));
    assert.equal(promptOne.body.version, 1);
    assert.equal(promptTwo.body.version, 2);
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
    let traces;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      traces = await json("/api/traces", { headers: { "x-admin-token": "test-admin" } });
      if (traces.body.traces.some(trace => trace.fallback === 1)) break;
    }
    assert.ok(traces.body.traces.some(trace => trace.fallback === 1));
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
