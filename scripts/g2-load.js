"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const ROOT = path.join(__dirname, "..");
const CHUNK_COUNT = 12;

function option(name, fallback) {
  const argument = process.argv.find(value => value.startsWith(`${name}=`));
  if (!argument) return fallback;
  const value = Number(argument.slice(name.length + 1));
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function startMockProvider() {
  const providerMs = option("--provider-ms", 300);
  const durations = new Map();
  let activeRequests = 0;
  let maxConcurrentRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/__stats") {
      return sendJson(res, 200, {
        maxConcurrentRequests,
        timings: [...durations].map(([id, timing]) => ({ id, ...timing }))
      });
    }
    if (req.method !== "POST" || req.url !== "/v1/openai/chat/completions") {
      return sendJson(res, 404, { error: "Not found" });
    }

    readJson(req).then(async body => {
      const prompt = (body.messages || []).map(message => message.content || "").join("\n");
      const match = /benchmark_id=([a-z0-9-]+)/i.exec(prompt);
      if (!match) return sendJson(res, 400, { error: "Missing benchmark request ID" });

      const started = performance.now();
      const id = match[1];
      const chunkDelay = providerMs / CHUNK_COUNT;
      activeRequests++;
      maxConcurrentRequests = Math.max(maxConcurrentRequests, activeRequests);
      let completed = false;
      const finish = () => {
        if (completed) return;
        completed = true;
        activeRequests--;
        durations.set(id, { durationMs: performance.now() - started });
      };
      res.once("finish", finish);
      res.once("close", finish);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache"
      });
      for (let index = 0; index < CHUNK_COUNT; index++) {
        await new Promise(resolve => setTimeout(resolve, chunkDelay));
        if (res.destroyed) return;
        const event = {
          choices: [{ index: 0, delta: { content: `chunk-${index} ` }, finish_reason: null }]
        };
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: CHUNK_COUNT, total_tokens: 12 + CHUNK_COUNT }
      })}\n\n`);
      res.end("data: [DONE]\n\n");
    }).catch(error => {
      if (!res.headersSent) sendJson(res, 400, { error: error.message });
      else res.destroy(error);
    });
  });

  server.listen(0, "127.0.0.1", () => {
    console.log(`Mock Groq provider listening on :${server.address().port}`);
  });
}

function startChild(args, env, label) {
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(
      `${label} startup timed out.\n${stdout}\n${stderr}`
    )), 10000);
    const inspect = () => {
      const match = /listening on :(\d+)/.exec(stdout);
      if (match) {
        clearTimeout(timeout);
        resolve(Number(match[1]));
      } else if (child.exitCode !== null) {
        clearTimeout(timeout);
        reject(new Error(`${label} exited during startup.\n${stdout}\n${stderr}`));
      }
    };
    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
      inspect();
    });
    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
      inspect();
    });
    child.once("exit", inspect);
  });
  return { child, ready };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise(resolve => child.once("exit", resolve)),
    new Promise(resolve => setTimeout(resolve, 3000))
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function runRequest(port, agent, apiKey, requestId) {
  const started = performance.now();
  const body = JSON.stringify({
    model: "auto",
    stream: true,
    max_tokens: 32,
    temperature: 0.7,
    messages: [{ role: "user", content: `benchmark_id=${requestId} stream a short response` }]
  });
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/v1/chat/completions",
      method: "POST",
      agent,
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "x-tomato-benchmark": "true",
        "content-length": Buffer.byteLength(body)
      }
    }, response => {
      let responseText = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { responseText += chunk; });
      response.on("end", () => {
        const totalMs = performance.now() - started;
        if (response.statusCode !== 200) {
          return reject(new Error(`Gateway returned HTTP ${response.statusCode}: ${responseText.slice(0, 300)}`));
        }
        if (response.headers["x-tomato-provider"] !== "groq") {
          return reject(new Error(`Expected Groq mock provider, got ${response.headers["x-tomato-provider"]}`));
        }
        if (!responseText.includes("data: [DONE]")) return reject(new Error("Stream did not end with [DONE]"));
        const gatewayOverheadMs = Number(response.trailers["x-tomato-gateway-overhead-ms"]);
        const providerElapsedMs = Number(response.trailers["x-tomato-provider-time-ms"]);
        const streamForwardingMs = Number(response.trailers["x-tomato-stream-forwarding-ms"]);
        if (![gatewayOverheadMs, providerElapsedMs, streamForwardingMs].every(Number.isFinite)) {
          return reject(new Error("Gateway did not return valid benchmark timing trailers"));
        }
        resolve({ id: requestId, totalMs, gatewayOverheadMs, providerElapsedMs, streamForwardingMs });
      });
      response.on("error", reject);
    });
    request.setTimeout(20000, () => request.destroy(new Error("Timed out waiting for the gateway stream")));
    request.on("error", reject);
    request.end(body);
  });
}

async function runWave(port, agent, apiKey, runId, wave, concurrency) {
  const requests = Array.from({ length: concurrency }, (_, index) =>
    runRequest(port, agent, apiKey, `${runId}-${wave}-${index}`));
  const results = await Promise.allSettled(requests);
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length) {
    throw new Error(`${failures.length}/${concurrency} streams failed: ${failures[0].reason.message}`);
  }
  return results.map(result => result.value);
}

async function run() {
  const concurrency = option("--concurrency", 50);
  const rounds = option("--rounds", 10);
  const providerMs = option("--provider-ms", 300);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-g2-load-"));
  let mock;
  let gateway;
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxTotalSockets: concurrency });
  try {
    mock = startChild([path.join(__dirname, "g2-load.js"), "--mock-provider", `--provider-ms=${providerMs}`], process.env, "Mock provider");
    const mockPort = await mock.ready;
    const gatewayEnv = {
      ...process.env,
      PORT: "0",
      TOMATO_DATA_DIR: dataDir,
      TOMATO_EVAL_MODE: "true",
      TOMATO_ADMIN_TOKEN: "load-test-admin-only",
      GEMINI_API_KEY: "",
      GROQ_API_KEY: "load-test-placeholder",
      GROQ_BASE_URL: `http://127.0.0.1:${mockPort}/v1/openai`,
      GROQ_MODEL: "load-test-model"
    };
    gateway = startChild(["--experimental-sqlite", path.join(ROOT, "server.js")], gatewayEnv, "Gateway");
    const gatewayPort = await gateway.ready;
    const baseUrl = `http://127.0.0.1:${gatewayPort}`;
    const health = await fetch(`${baseUrl}/health`);
    if (!health.ok) throw new Error(`Gateway health check failed with HTTP ${health.status}`);

    const teamResponse = await fetch(`${baseUrl}/api/eval/team`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "G2 isolated load test",
        rpm: 10000,
        budget_inr: 100000,
        token_budget: 10000000,
        policy: "fastest"
      })
    });
    if (!teamResponse.ok) throw new Error(`Could not create benchmark team: HTTP ${teamResponse.status}`);
    const { api_key: apiKey } = await teamResponse.json();
    const runId = `g2-${Date.now()}-${process.pid}`;

    await runWave(gatewayPort, agent, apiKey, runId, "warmup", concurrency);
    const measured = [];
    for (let round = 0; round < rounds; round++) {
      measured.push(...await runWave(gatewayPort, agent, apiKey, runId, round, concurrency));
    }

    const statsResponse = await fetch(`http://127.0.0.1:${mockPort}/__stats`);
    if (!statsResponse.ok) throw new Error("Could not read mock provider timings");
    const providerStats = await statsResponse.json();
    if (providerStats.maxConcurrentRequests < concurrency) {
      throw new Error(`Mock provider observed only ${providerStats.maxConcurrentRequests}/${concurrency} concurrent streams`);
    }
    const providerTimings = new Map(providerStats.timings.map(item => [item.id, item]));
    const samples = measured.map(result => {
      const provider = providerTimings.get(result.id);
      if (!provider || !Number.isFinite(provider.durationMs)) {
        throw new Error(`Missing mock provider timing for ${result.id}`);
      }
      return {
        totalMs: result.totalMs,
        mockProviderMs: provider.durationMs,
        providerMs: result.providerElapsedMs,
        forwardingMs: result.streamForwardingMs,
        overheadMs: result.gatewayOverheadMs
      };
    });
    const overheads = samples.map(sample => sample.overheadMs);
    let metrics = null;
    const expectedTraces = concurrency * (rounds + 1);
    for (let attempt = 0; attempt < 40; attempt++) {
      const metricsResponse = await fetch(`${baseUrl}/api/metrics`, {
        headers: { "x-admin-token": "load-test-admin-only" }
      });
      if (metricsResponse.ok) metrics = await metricsResponse.json();
      if (metrics && metrics.requests >= expectedTraces) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!metrics || metrics.requests < expectedTraces) {
      throw new Error(`Trace worker persisted ${metrics && metrics.requests || 0}/${expectedTraces} requests`);
    }

    console.log(JSON.stringify({
      benchmark: "G2 provider-excluded streaming overhead",
      concurrency,
      warmup_streams: concurrency,
      measured_streams: measured.length,
      rounds,
      observed_provider_concurrency: providerStats.maxConcurrentRequests,
      mock_provider_ms_target: providerMs,
      node: process.version,
      platform: `${os.type()} ${os.release()}`,
      cpu: os.cpus()[0] && os.cpus()[0].model,
      measured: {
        total_latency_ms: {
          p50: Number(percentile(samples.map(sample => sample.totalMs), 0.5).toFixed(2)),
          p95: Number(percentile(samples.map(sample => sample.totalMs), 0.95).toFixed(2))
        },
        provider_time_ms: {
          p50: Number(percentile(samples.map(sample => sample.providerMs), 0.5).toFixed(2)),
          p95: Number(percentile(samples.map(sample => sample.providerMs), 0.95).toFixed(2))
        },
        mock_provider_handler_ms: {
          p50: Number(percentile(samples.map(sample => sample.mockProviderMs), 0.5).toFixed(2)),
          p95: Number(percentile(samples.map(sample => sample.mockProviderMs), 0.95).toFixed(2))
        },
        stream_forwarding_ms: {
          p50: Number(percentile(samples.map(sample => sample.forwardingMs), 0.5).toFixed(2)),
          p95: Number(percentile(samples.map(sample => sample.forwardingMs), 0.95).toFixed(2))
        },
        gateway_overhead_ms: {
          p50: Number(percentile(overheads, 0.5).toFixed(2)),
          p95: Number(percentile(overheads, 0.95).toFixed(2)),
          p99: Number(percentile(overheads, 0.99).toFixed(2))
        }
      },
      gateway_trace_requests: metrics && metrics.requests,
      target_p95_ms: 50,
      passed: percentile(overheads, 0.95) < 50
    }, null, 2));
    if (percentile(overheads, 0.95) >= 50) process.exitCode = 1;
  } finally {
    agent.destroy();
    await stopChild(gateway && gateway.child);
    await stopChild(mock && mock.child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--mock-provider")) {
  startMockProvider();
} else {
  run().catch(error => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
