"use strict";

/**
 * Prompt versioning and eval dataset/run endpoints.
 */

const crypto = require("node:crypto");
const { db } = require("../../db");
const { now } = require("../../utils");
const { runEvalBackground } = require("../../completion");

module.exports = async function workflowRoutes(app) {
  app.get("/api/prompts", async () => ({
    prompts: db.prepare("SELECT name, version, template, active, created_at FROM prompts ORDER BY name, version DESC").all()
  }));

  app.post("/api/prompts/:name", async (request, reply) => {
    const { name } = request.params;
    const previous = db.prepare("SELECT MAX(version) AS version FROM prompts WHERE name = ?").get(name);
    const version = (previous.version || 0) + 1;
    db.prepare("INSERT INTO prompts (name, version, template, active, created_at) VALUES (?, ?, ?, 0, ?)")
      .run(name, version, String(request.body.template || ""), now());
    return reply.code(201).send({ name, version });
  });

  app.get("/api/prompts/:name/active", async (request, reply) => {
    const prompt = db.prepare("SELECT name, version, template, created_at FROM prompts WHERE name = ? AND active = 1")
      .get(request.params.name);
    return prompt ? { prompt } : reply.code(404).send({ error: "No active prompt version" });
  });

  app.post("/api/prompts/:name/versions/:version/promote", async (request, reply) => {
    const { name, version } = request.params;
    const versionNumber = Number(version);
    const exists = db.prepare("SELECT 1 AS yes FROM prompts WHERE name = ? AND version = ?").get(name, versionNumber);
    if (!exists) return reply.code(404).send({ error: "Prompt version not found" });
    db.prepare("UPDATE prompts SET active = 0 WHERE name = ?").run(name);
    db.prepare("UPDATE prompts SET active = 1 WHERE name = ? AND version = ?").run(name, versionNumber);
    return { name, active_version: versionNumber };
  });

  app.post("/api/evals/datasets", async (request, reply) => {
    const body = request.body;
    if (!Array.isArray(body.cases)) return reply.code(400).send({ error: "cases must be an array" });
    const id = crypto.randomUUID();
    const name = body.name || "dataset";
    db.prepare("INSERT INTO eval_datasets (id, name, cases, created_at) VALUES (?, ?, ?, ?)")
      .run(id, name, JSON.stringify(body.cases), now());
    return reply.code(201).send({ id, name });
  });

  app.get("/api/evals/datasets", async () => ({
    datasets: db.prepare("SELECT id, name, created_at FROM eval_datasets").all()
  }));

  app.post("/api/evals/runs", async (request, reply) => {
    const body = request.body;
    const dataset = db.prepare("SELECT * FROM eval_datasets WHERE id = ?").get(body.dataset_id);
    if (!dataset) return reply.code(404).send({ error: "Eval dataset not found" });
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO eval_runs (id, dataset_id, results, status, created_at) VALUES (?, ?, '[]', 'queued', ?)")
      .run(id, dataset.id, now());
    setImmediate(() => runEvalBackground(id, dataset, body));
    return reply.code(202).send({ id, status: "queued" });
  });

  app.get("/api/evals/runs", async () => ({
    runs: db.prepare("SELECT id, dataset_id, results, status, error, created_at FROM eval_runs ORDER BY created_at DESC").all()
      .map(row => ({ ...row, results: JSON.parse(row.results) }))
  }));
};
