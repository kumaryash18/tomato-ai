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

test("Groq streams tool-call deltas and falls back on a retryable provider error", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-groq-stream-"));
  let groqCalls = 0;
  const provider = http.createServer(async (req, res) => {
    const body = await readJson(req);
    groqCalls++;
    const text = JSON.stringify(body.messages || []);
    if (text.includes("force-429")) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limited", code: "rate_limit" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
    })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: "call_1", type: "function",
        function: { name: "lookup_order", arguments: "{\"order_id\":\"ORD-" }
      }] }, finish_reason: null }]
    })}\n\n`);
    setTimeout(() => {
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{
          index: 0, function: { arguments: "1001}" }
        }] }, finish_reason: null }]
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 11, completion_tokens: 6 }
      })}\n\n`);
      res.end("data: [DONE]\n\n");
    }, 100);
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
      GROQ_API_KEY: "test-groq-key",
      GROQ_BASE_URL: `http://127.0.0.1:${providerPort}/v1/openai`,
      GEMINI_API_KEY: ""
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
    const teamResponse = await fetch(`${baseUrl}/api/eval/team`, { method: "POST" });
    const { api_key: apiKey } = await teamResponse.json();
    const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
    const streamed = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "Look up order ORD-1001." }],
        tools: [{ type: "function", function: { name: "lookup_order", parameters: {
          type: "object", properties: { order_id: { type: "string" } }
        } } }],
        stream: true
      })
    });
    assert.equal(streamed.status, 200);
    assert.equal(streamed.headers.get("x-tomato-provider"), "groq");
    const reader = streamed.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    let responseText = decoder.decode(first.value);
    assert.match(responseText, /chat\.completion\.chunk/);
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      responseText += decoder.decode(value);
    }
    assert.match(responseText, /lookup_order/);
    assert.match(responseText, /"arguments":"1001}"/);
    assert.match(responseText, /data: \[DONE\]/);

    const chaos = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { ...headers, "x-tomato-chaos": "fail-provider=groq" },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "Chaos should still return a stream." }],
        stream: true
      })
    });
    assert.equal(chaos.status, 200);
    assert.equal(chaos.headers.get("x-tomato-provider"), "local");
    assert.match(await chaos.text(), /data: \[DONE\]/);

    const fallback = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "force-429" }] })
    });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get("x-tomato-provider"), "local");
    assert.ok(groqCalls >= 3, "retryable 429 should retry before falling back");
    const opensBreaker = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "force-429" }] })
    });
    assert.equal(opensBreaker.status, 200);
    const callsAfterBreakerOpen = groqCalls;
    const skippedByBreaker = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "force-429" }] })
    });
    assert.equal(skippedByBreaker.status, 200);
    assert.equal(skippedByBreaker.headers.get("x-tomato-provider"), "local");
    assert.equal(groqCalls, callsAfterBreakerOpen, "an open circuit skips new provider attempts");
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
