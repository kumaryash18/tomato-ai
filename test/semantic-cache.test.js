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

test("embedding cache reuses similar answers only within the owning team", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-semantic-cache-"));
  let generationCount = 0;
  const provider = http.createServer(async (req, res) => {
    const body = await readJson(req);
    if (req.url.includes(":embedContent")) {
      const text = body.content.parts.map(part => part.text || "").join(" ");
      const values = /refund|return/i.test(text) ? [1, 0, 0] : [0, 1, 0];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ embedding: { values } }));
      return;
    }
    generationCount++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "A refund is available." }] } }],
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 5 }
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
      TOMATO_EVAL_MODE: "true",
      TOMATO_ADMIN_TOKEN: "test-admin",
      GEMINI_API_KEY: "test-embedding-key",
      GEMINI_BASE_URL: `http://127.0.0.1:${providerPort}/v1beta`,
      GROQ_API_KEY: ""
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
    const createTeam = async () => {
      const response = await fetch(`${baseUrl}/api/eval/team`, { method: "POST" });
      return (await response.json()).api_key;
    };
    const firstKey = await createTeam();
    const secondKey = await createTeam();
    const request = async (apiKey, prompt) => fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: prompt }],
        temperature: 0
      })
    });

    const first = await request(firstKey, "Can I refund my delivered order?");
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-tomato-cache-hit"), "false");
    const exact = await request(firstKey, "Can I refund my delivered order?");
    assert.equal(exact.status, 200);
    assert.equal(exact.headers.get("x-tomato-cache-hit"), "true");
    assert.equal((await exact.json()).choices[0].message.content, "A refund is available.");
    assert.equal(generationCount, 1, "an identical eligible request should not call the provider again");

    const similar = await request(firstKey, "Is a return possible for my delivered order?");
    assert.equal(similar.status, 200);
    assert.equal(similar.headers.get("x-tomato-cache-hit"), "true");
    assert.equal((await similar.json()).choices[0].message.content, "A refund is available.");
    assert.equal(generationCount, 1);

    const isolated = await request(secondKey, "Is a return possible for my delivered order?");
    assert.equal(isolated.status, 200);
    assert.equal(isolated.headers.get("x-tomato-cache-hit"), "false");
    assert.equal(generationCount, 2);
    let traces;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      const response = await fetch(`${baseUrl}/api/traces`, { headers: { "x-admin-token": "test-admin" } });
      traces = await response.json();
      if (traces.traces.some(trace => trace.cache_hit === 1)) break;
    }
    const cacheTrace = traces.traces.find(trace => trace.cache_hit === 1);
    assert.ok(cacheTrace);
    assert.ok(cacheTrace.embedding_tokens > 0);
    assert.ok(cacheTrace.cost_inr > 0);
    assert.match(errors, /"event":"cache_hit"/);
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(resolve, 2000).unref();
    });
    await new Promise(resolve => provider.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
