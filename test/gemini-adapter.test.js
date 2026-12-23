const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

function listen(server) {
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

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

test("translates OpenAI-compatible messages and tool calls to and from Gemini", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-gemini-"));
  const observed = [];
  const provider = http.createServer(async (req, res) => {
    const body = await readJson(req);
    observed.push({ url: req.url, headers: req.headers, body });
    const userText = JSON.stringify(body.contents || []);
    if (userText.includes("force-provider-failure")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: {
        code: 400, status: "INVALID_ARGUMENT",
        message: "Invalid request: generation config is not supported."
      } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (observed.length === 1) {
      res.end(JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "lookup_order", args: { order_id: "ORD-1001" } } }] } }],
        usageMetadata: { promptTokenCount: 23, candidatesTokenCount: 7 }
      }));
    } else {
      res.end(JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "The order is eligible for a refund." }] } }],
        usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 9 }
      }));
    }
  });
  const providerPort = await listen(provider);
  const child = spawn(process.execPath, ["--experimental-sqlite", path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PORT: "0",
      TOMATO_DATA_DIR: dataDir,
      TOMATO_EVAL_MODE: "true",
      TOMATO_ADMIN_TOKEN: "test-admin",
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_BASE_URL: `http://127.0.0.1:${providerPort}/v1beta`,
      GEMINI_MODEL: "gemini-test-model",
      GROQ_API_KEY: ""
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
    const createdResponse = await fetch(`${baseUrl}/api/eval/team`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({})
    });
    const { api_key: apiKey } = await createdResponse.json();
    const request = async body => {
      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      return {
        status: response.status,
        provider: response.headers.get("x-tomato-provider"),
        body: await response.json()
      };
    };

    const first = await request({
      model: "auto",
      messages: [
        { role: "system", content: "Check order eligibility." },
        { role: "user", content: "Look up ORD-1001." }
      ],
      tools: [{
        type: "function",
        function: {
          name: "lookup_order",
          description: "Look up an order",
          parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] }
        }
      }],
      tool_choice: "auto",
      max_tokens: 100
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.choices[0].finish_reason, "tool_calls");
    assert.equal(first.body.choices[0].message.tool_calls[0].function.name, "lookup_order");
    assert.deepEqual(JSON.parse(first.body.choices[0].message.tool_calls[0].function.arguments), { order_id: "ORD-1001" });
    assert.equal(first.body.usage.prompt_tokens, 23);
    assert.match(observed[0].url, /\/models\/gemini-test-model:generateContent$/);
    assert.equal(observed[0].headers["x-goog-api-key"], "test-gemini-key");
    assert.deepEqual(observed[0].body.systemInstruction, { parts: [{ text: "Check order eligibility." }] });
    assert.deepEqual(observed[0].body.contents, [{ role: "user", parts: [{ text: "Look up ORD-1001." }] }]);
    assert.equal(observed[0].body.generationConfig.maxOutputTokens, 100);
    assert.equal(observed[0].body.tools[0].functionDeclarations[0].name, "lookup_order");

    const second = await request({
      model: "auto",
      messages: [
        { role: "assistant", content: null, tool_calls: [{
          id: "call_1", type: "function", function: { name: "lookup_order", arguments: "{\"order_id\":\"ORD-1001\"}" }
        }] },
        { role: "tool", tool_call_id: "call_1", content: "{\"status\":\"delivered\",\"refundable\":true}" },
        { role: "user", content: "Explain the result." }
      ]
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.choices[0].message.content, "The order is eligible for a refund.");
    assert.deepEqual(observed[1].body.contents, [
      { role: "model", parts: [{ functionCall: { name: "lookup_order", args: { order_id: "ORD-1001" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup_order", response: { status: "delivered", refundable: true } } }] },
      { role: "user", parts: [{ text: "Explain the result." }] }
    ]);

    const fallback = await request({
      model: "auto",
      messages: [{ role: "user", content: "force-provider-failure" }]
    });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.provider, "local");
    for (let attempt = 0; attempt < 20 && !logs.includes("provider_fallback_selected"); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.match(logs, /"event":"provider_attempt_failed"/);
    assert.match(logs, /"http_status":400/);
    assert.match(logs, /"provider_code":"INVALID_ARGUMENT"/);
    assert.match(logs, /"event":"provider_fallback_selected"/);
    assert.match(logs, /"selected_provider":"local"/);
    assert.doesNotMatch(logs, /test-gemini-key/);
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
