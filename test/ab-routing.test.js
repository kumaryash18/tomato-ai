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

test("basic A/B routing splits traffic, isolates cache, and reports online metrics", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-ab-"));
  const calls = { gemini: 0, groq: 0 };
  const provider = http.createServer(async (req, res) => {
    await readJson(req);
    if (req.url.includes("generateContent")) {
      calls.gemini++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "gemini-reply" }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
      }));
      return;
    }
    calls.groq++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-mock", object: "chat.completion", created: 1, model: "groq-test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "groq-reply" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }));
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const providerPort = provider.address().port;
  const child = spawn(process.execPath, ["--experimental-sqlite", path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: "0",
      TOMATO_DATA_DIR: dataDir,
      TOMATO_ADMIN_TOKEN: "test-admin",
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_BASE_URL: `http://127.0.0.1:${providerPort}/v1beta`,
      GEMINI_MODEL: "gemini-test-model",
      GROQ_API_KEY: "test-groq-key",
      GROQ_BASE_URL: `http://127.0.0.1:${providerPort}/v1/openai`,
      GROQ_MODEL: "groq-test-model"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let logs = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { logs += chunk.toString(); });
  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Server startup timed out: ${output}\n${logs}`)), 8000);
      const inspect = () => {
        const match = /listening on :(\d+)/.exec(output);
        if (match) {
          clearTimeout(deadline);
          resolve(`http://127.0.0.1:${match[1]}`);
        } else if (child.exitCode !== null) {
          clearTimeout(deadline);
          reject(new Error(`Server exited during startup: ${output}\n${logs}`));
        }
      };
      child.stdout.on("data", inspect);
      child.on("exit", inspect);
      inspect();
    });
    const adminHeaders = { "x-admin-token": "test-admin", "content-type": "application/json" };
    const created = await (await fetch(`${baseUrl}/api/teams`, {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ name: "ab-test", policy: "best-quality", rpm: 500 })
    })).json();
    const teamId = created.id;
    const apiKey = created.api_key;
    const chatHeaders = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
    const chat = async body => {
      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST", headers: chatHeaders, body: JSON.stringify(body)
      });
      return { status: response.status, provider: response.headers.get("x-tomato-provider"), body: await response.json() };
    };

    const invalid = await fetch(`${baseUrl}/api/teams/${teamId}`, {
      method: "PATCH", headers: adminHeaders, body: JSON.stringify({ ab_split: 1.5 })
    });
    assert.equal(invalid.status, 400);

    // Force variant A (all requests to variant A), then variant B (all to B) with the
    // same deterministic prompt to verify the cache does not leak across variants.
    const patchedA = await (await fetch(`${baseUrl}/api/teams/${teamId}`, {
      method: "PATCH", headers: adminHeaders,
      body: JSON.stringify({ ab_enabled: true, ab_b_policy: "cheapest", ab_split: 0 })
    })).json();
    assert.equal(patchedA.ab_enabled, true);
    assert.equal(patchedA.ab_b_policy, "cheapest");
    assert.equal(patchedA.ab_split, 0);
    const deterministic = { model: "auto", messages: [{ role: "user", content: "Same prompt for both variants" }], temperature: 0 };
    const first = await chat(deterministic);
    assert.equal(first.status, 200);
    assert.equal(first.provider, "gemini");
    assert.equal(first.body.choices[0].message.content, "gemini-reply");

    await fetch(`${baseUrl}/api/teams/${teamId}`, {
      method: "PATCH", headers: adminHeaders, body: JSON.stringify({ ab_split: 1 })
    });
    const second = await chat(deterministic);
    assert.equal(second.status, 200);
    assert.equal(second.provider, "groq");
    assert.equal(second.body.choices[0].message.content, "groq-reply");

    // Restore a 50/50 split and generate live traffic for online metrics.
    await fetch(`${baseUrl}/api/teams/${teamId}`, {
      method: "PATCH", headers: adminHeaders, body: JSON.stringify({ ab_split: 0.5 })
    });
    for (let i = 0; i < 40; i++) {
      const result = await chat({ model: "auto", messages: [{ role: "user", content: `Request ${i}` }] });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      if (result.provider === "gemini") assert.equal(result.body.choices[0].message.content, "gemini-reply");
      else assert.equal(result.body.choices[0].message.content, "groq-reply");
    }

    // Explicit model selection bypasses A/B assignment and trace labeling.
    const explicit = await chat({ model: "local", messages: [{ role: "user", content: "Explicit local model" }] });
    assert.equal(explicit.status, 200);

    const teamTraces = (await (await fetch(`${baseUrl}/api/traces?team_id=${teamId}&limit=100`, {
      headers: adminHeaders
    })).json()).traces;
    const abA = teamTraces.filter(trace => trace.route === "ab-a:best-quality");
    const abB = teamTraces.filter(trace => trace.route === "ab-b:cheapest");
    assert.ok(abA.length > 5, `expected multiple A traces, got ${abA.length}`);
    assert.ok(abB.length > 5, `expected multiple B traces, got ${abB.length}`);
    assert.equal(abA.length + abB.length, 42);
    assert.ok(abA.every(trace => trace.provider === "gemini"));
    assert.ok(abB.every(trace => trace.provider === "groq"));
    assert.ok(teamTraces.some(trace => trace.route === "best-quality"));

    const metrics = await (await fetch(`${baseUrl}/api/ab/metrics?team_id=${teamId}`, {
      headers: adminHeaders
    })).json();
    assert.equal(metrics.variants.length, 2);
    assert.deepEqual(metrics.variants.map(variant => variant.route), ["ab-a:best-quality", "ab-b:cheapest"]);
    assert.equal(metrics.variants.reduce((sum, variant) => sum + variant.requests, 0), 42);
    assert.ok(metrics.variants.every(variant => variant.error_rate === 0 && variant.avg_cost_inr > 0 &&
      variant.p95_latency_ms >= 0 && variant.cache_hit_rate === 0));
    assert.ok(calls.gemini > 0 && calls.groq > 0);

    await fetch(`${baseUrl}/api/teams/${teamId}`, {
      method: "PATCH", headers: adminHeaders, body: JSON.stringify({ ab_enabled: false })
    });
    const afterDisable = await chat({ model: "auto", messages: [{ role: "user", content: "After disable" }] });
    assert.equal(afterDisable.status, 200);
    const finalTraces = (await (await fetch(`${baseUrl}/api/traces?team_id=${teamId}&limit=100`, {
      headers: adminHeaders
    })).json()).traces;
    assert.equal(finalTraces[0].route, "best-quality");
  } finally {
    child.kill();
    await new Promise(resolve => child.once("exit", resolve));
    provider.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
