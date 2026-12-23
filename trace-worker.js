const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

const db = new DatabaseSync(workerData.databasePath);
db.exec("PRAGMA busy_timeout = 5000;");
const insert = db.prepare(`
  INSERT INTO traces (id, team_id, route, provider, prompt_tokens, completion_tokens, embedding_tokens,
    cost_inr, latency_ms, cache_hit, fallback, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

parentPort.on("message", message => {
  if (message.type === "close") {
    db.close();
    parentPort.postMessage({ type: "closed" });
    return;
  }
  try {
    insert.run(message.id, message.teamId, message.route, message.provider, message.promptTokens,
      message.completionTokens, message.embeddingTokens || 0, message.costInr, message.latencyMs, message.cacheHit ? 1 : 0,
      message.fallback ? 1 : 0, message.status, message.createdAt);
  } catch (error) {
    parentPort.postMessage({ type: "error", message: error.message });
  }
});
