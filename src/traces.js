"use strict";

/**
 * Asynchronous trace persistence.
 * Traces are queued in memory and handed to trace-worker.js so request latency
 * is not blocked on SQLite writes; if no worker is running they are drained inline.
 */

const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { DATA_DIR } = require("./config");
const { db, insertTrace } = require("./db");
const { redact } = require("./privacy");
const { now } = require("./utils");

const traceQueue = [];
let drainingTraces = false;
let traceWorker = null;

function pushTrace(trace) {
  const record = { embeddingTokens: 0, ...trace };
  if (traceWorker) traceWorker.postMessage(record);
  else traceQueue.push(record);
}

function drainTraces() {
  if (drainingTraces) return;
  drainingTraces = true;
  try {
    while (traceQueue.length) {
      const t = traceQueue.shift();
      insertTrace.run(t.id, t.teamId, t.route, t.provider, t.promptTokens, t.completionTokens, t.embeddingTokens || 0,
        t.costInr, t.latencyMs, t.cacheHit ? 1 : 0, t.fallback ? 1 : 0, t.status, t.createdAt);
    }
  } finally {
    drainingTraces = false;
  }
}

function startTraceWorker(onClosed) {
  traceWorker = new Worker(path.join(__dirname, "..", "trace-worker.js"), {
    workerData: { databasePath: path.join(DATA_DIR, "tomato.sqlite") }
  });
  traceWorker.on("message", message => {
    if (message.type === "error") console.error(`${now()} trace persistence failed: ${redact(message.message)}`);
    if (message.type === "closed") onClosed();
  });
  traceWorker.on("error", error => {
    console.error(`${now()} trace worker failed: ${redact(error.message)}`);
    traceWorker = null;
  });
  traceWorker.on("exit", code => {
    if (code !== 0 && traceWorker) {
      console.error(`${now()} trace worker exited with code ${code}`);
      traceWorker = null;
    }
  });
  for (const trace of traceQueue.splice(0)) traceWorker.postMessage(trace);
}

// Called during graceful shutdown after the HTTP server has stopped accepting requests.
function closeTraceWorker() {
  if (traceWorker) traceWorker.postMessage({ type: "close" });
  else {
    drainTraces();
    db.close();
    process.exit(0);
  }
}

module.exports = { pushTrace, drainTraces, startTraceWorker, closeTraceWorker };
