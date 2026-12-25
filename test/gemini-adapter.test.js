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
    if (req.url.includes(":streamGenerateContent?alt=sse")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "stream-" }] } }] })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: "works" }] } }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 }
        })}\n\n`);
        res.end();
      }, 100);
      return;
    }
    if (body.generationConfig && body.generationConfig.responseMimeType === "application/json") {
      const repairing = JSON.stringify(body.systemInstruction || {}).includes("Repair the previous output");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: repairing ? "{\"ok\":true}" : "{\"ok\":\"wrong\"}" }] } }],
        usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 9 }
      }));
      return;
    }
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
          id: "call_1", type: "function", function: {
            name: "lookup_order", arguments: "{\"order_id\":\"ORD-1001\",\"phone\":\"9876543210\"}"
          }
        }] },
        { role: "tool", tool_call_id: "call_1", content: "{\"status\":\"delivered\",\"refundable\":true}" },
        { role: "user", content: "Explain the result." }
      ]
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.choices[0].message.content, "The order is eligible for a refund.");
    assert.deepEqual(observed[1].body.contents, [
      { role: "model", parts: [{ functionCall: { name: "lookup_order", args: {
        order_id: "ORD-1001", phone: "[REDACTED_PHONE]"
      } } }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup_order", response: { status: "delivered", refundable: true } } }] },
      { role: "user", parts: [{ text: "Explain the result." }] }
    ]);

    const unknownModel = await request({
      model: "model-not-configured-by-tomato",
      messages: [{ role: "user", content: "Use the team's routing policy." }]
    });
    assert.equal(unknownModel.status, 200);
    assert.equal(unknownModel.provider, "gemini");
    assert.equal(unknownModel.body.model, "gemini-test-model");
    assert.match(observed[2].url, /\/models\/gemini-test-model:generateContent$/);

    const explicitLocal = await request({
      model: "local",
      messages: [{ role: "user", content: "Use the local provider." }]
    });
    assert.equal(explicitLocal.status, 200);
    assert.equal(explicitLocal.provider, "local");
    assert.equal(explicitLocal.body.model, "tomato-local");

    const pii = await request({
      model: "auto",
      messages: [{ role: "user", content: "Phone 9876543210, email test@example.com, Aadhaar 234567890123, PAN ABCDE1234F." }]
    });
    assert.equal(pii.status, 200, JSON.stringify(pii.body));
    const providerPiiPayload = JSON.stringify(observed[3].body.contents);
    assert.doesNotMatch(providerPiiPayload, /9876543210|test@example\.com|234567890123|ABCDE1234F/);
    assert.match(providerPiiPayload, /\[REDACTED_PHONE\]/);
    assert.match(providerPiiPayload, /\[REDACTED_EMAIL\]/);
    assert.match(providerPiiPayload, /\[REDACTED_AADHAAR\]/);
    assert.match(providerPiiPayload, /\[REDACTED_PAN\]/);

    const hindiPii = await request({
      model: "auto",
      messages: [{ role: "user", content: "नाम: राहुल शर्मा, पता: 12 एमजी रोड दिल्ली 110001, फोन: ९८७६५४३२१०, आधार: २३४५-६७८९-०१२३" }]
    });
    assert.equal(hindiPii.status, 200, JSON.stringify(hindiPii.body));
    const providerHindiPayload = JSON.stringify(observed[4].body.contents);
    assert.doesNotMatch(providerHindiPayload, /राहुल शर्मा|12 एमजी रोड दिल्ली 110001|९८७६५४३२१०|२३४५-६७८९-०१२३/);
    assert.match(providerHindiPayload, /\[REDACTED_NAME\]/);
    assert.match(providerHindiPayload, /\[REDACTED_ADDRESS\]/);
    assert.match(providerHindiPayload, /\[REDACTED_PHONE\]/);
    assert.match(providerHindiPayload, /\[REDACTED_AADHAAR\]/);

    const streamed = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "Return a true stream." }],
        stream: true,
        stream_options: { include_usage: true }
      })
    });
    assert.equal(streamed.status, 200, await streamed.clone().text());
    assert.equal(streamed.headers.get("x-tomato-provider"), "gemini");
    const streamReader = streamed.body.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await streamReader.read();
    assert.match(decoder.decode(firstChunk.value), /stream-/);
    let remaining = "";
    while (true) {
      const { value, done } = await streamReader.read();
      if (done) break;
      remaining += decoder.decode(value);
    }
    assert.match(remaining, /works/);
    assert.match(remaining, /"prompt_tokens":5/);
    assert.match(remaining, /data: \[DONE\]/);
    assert.ok(observed.some(request => request.url.includes(":streamGenerateContent?alt=sse")));

    const repaired = await request({
      model: "auto",
      messages: [{ role: "user", content: "Return a valid JSON object." }],
      response_format: { type: "json_schema", json_schema: {
        name: "result",
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false
        }
      } }
    });
    assert.equal(repaired.status, 200);
    assert.deepEqual(JSON.parse(repaired.body.choices[0].message.content), { ok: true });
    assert.equal(repaired.body.usage.prompt_tokens, 62);
    assert.equal(repaired.body.usage.completion_tokens, 18);

    const chaosResponse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "x-tomato-chaos": "fail-provider=gemini"
      },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "Exercise provider chaos fallback." }] })
    });
    assert.equal(chaosResponse.status, 200);
    assert.equal(chaosResponse.headers.get("x-tomato-provider"), "local");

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
