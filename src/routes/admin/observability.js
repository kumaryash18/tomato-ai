"use strict";

/**
 * Dashboard read endpoints: metrics, traces, shadow comparisons,
 * daily UTC spend analytics, and cache statistics.
 */

const { db } = require("../../db");
const { paginationMeta, paginationParams } = require("../../utils");
const { getCacheEntryCount } = require("../../cache");
const { shadowQueueState } = require("../../shadow");

module.exports = async function observabilityRoutes(app) {
  app.get("/api/metrics", async () => {
    const summary = db.prepare(`SELECT COUNT(*) AS requests,
      SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
      SUM(cost_inr) AS spend_inr, AVG(latency_ms) AS avg_latency_ms,
      SUM(cache_hit) AS cache_hits FROM traces`).get();
    const percentiles = db.prepare("SELECT latency_ms FROM traces ORDER BY latency_ms").all().map(row => row.latency_ms);
    const percentile = p => percentiles.length ? percentiles[Math.ceil(p * percentiles.length) - 1] : 0;
    const teams = db.prepare(`SELECT t.id, t.name, t.budget_inr, t.spent_inr, t.token_budget, t.tokens_used,
      SUM(tr.cost_inr) AS spend_inr, COUNT(tr.id) AS requests
      FROM teams t LEFT JOIN traces tr ON tr.team_id = t.id GROUP BY t.id ORDER BY spend_inr DESC`).all();
    return {
      ...summary,
      error_rate: summary.requests ? summary.errors / summary.requests : 0,
      p50_latency_ms: percentile(0.5),
      p95_latency_ms: percentile(0.95),
      teams
    };
  });

  // Live A/B metrics derived from traces tagged `ab-a:<policy>` / `ab-b:<policy>`.
  app.get("/api/ab/metrics", async request => {
    const filters = ["tr.route LIKE 'ab-%'"];
    const params = [];
    if (request.query.team_id) { filters.push("tr.team_id = ?"); params.push(request.query.team_id); }
    const where = filters.join(" AND ");
    const rows = db.prepare(`SELECT tr.route, tr.team_id, t.name AS team_name,
      COUNT(*) AS requests, SUM(CASE WHEN tr.status >= 400 THEN 1 ELSE 0 END) AS errors,
      AVG(tr.latency_ms) AS avg_latency_ms, AVG(tr.cost_inr) AS avg_cost_inr,
      SUM(tr.cache_hit) AS cache_hits
      FROM traces tr JOIN teams t ON t.id = tr.team_id
      WHERE ${where} GROUP BY tr.route, tr.team_id ORDER BY tr.team_id, tr.route`).all(...params);
    const latencies = db.prepare(`SELECT tr.route, tr.team_id, tr.latency_ms FROM traces tr
      WHERE ${where} ORDER BY tr.latency_ms`).all(...params);
    const byGroup = new Map();
    for (const row of latencies) {
      const key = `${row.team_id}\0${row.route}`;
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(row.latency_ms);
    }
    const variants = rows.map(row => {
      const samples = byGroup.get(`${row.team_id}\0${row.route}`) || [];
      return {
        ...row,
        error_rate: row.errors / row.requests,
        cache_hit_rate: row.cache_hits / row.requests,
        p95_latency_ms: samples.length ? samples[Math.ceil(0.95 * samples.length) - 1] : 0
      };
    });
    return { variants };
  });

  app.get("/api/traces", async request => {
    const paging = paginationParams(request.query, 10, 100, 100);
    const filters = [];
    const params = [];
    if (request.query.team_id) { filters.push("tr.team_id = ?"); params.push(request.query.team_id); }
    if (request.query.status === "error") filters.push("tr.status >= 400");
    else if (request.query.status === "ok") filters.push("tr.status < 400");
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const total = db.prepare(`SELECT COUNT(*) AS count FROM traces tr ${where}`).get(...params).count;
    const pageSize = paging.paged ? paging.pageSize : paging.limit;
    const page = paging.paged ? paging.page : 1;
    const rows = paging.paged
      ? db.prepare(`SELECT tr.*, t.name AS team_name FROM traces tr
          JOIN teams t ON t.id = tr.team_id ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .all(...params, pageSize, paging.offset)
      : db.prepare(`SELECT tr.*, t.name AS team_name FROM traces tr
          JOIN teams t ON t.id = tr.team_id ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params, paging.limit);
    return { traces: rows, ...paginationMeta(total, page, pageSize) };
  });

  app.get("/api/traces/:traceId", async (request, reply) => {
    const trace = db.prepare(`SELECT tr.*, t.name AS team_name FROM traces tr
      JOIN teams t ON t.id = tr.team_id WHERE tr.id = ?`).get(request.params.traceId);
    return trace ? { trace } : reply.code(404).send({ error: "Trace not found" });
  });

  app.get("/api/shadow", async request => {
    const paging = paginationParams(request.query, 10, 100, 50);
    const summary = db.prepare(`SELECT COUNT(*) AS comparisons,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status = 'skipped_budget' THEN 1 ELSE 0 END) AS skipped_budget,
      SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END) AS dropped,
      SUM(CASE WHEN status = 'completed' AND output_changed = 1 THEN 1 ELSE 0 END) AS changed,
      SUM(candidate_cost_inr) AS candidate_spend_inr,
      AVG(CASE WHEN status = 'completed' THEN candidate_latency_ms END) AS avg_candidate_latency_ms
      FROM shadow_comparisons`).get();
    const filters = [];
    const params = [];
    if (request.query.team_id) { filters.push("sc.team_id = ?"); params.push(request.query.team_id); }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const total = db.prepare(`SELECT COUNT(*) AS count FROM shadow_comparisons sc ${where}`).get(...params).count;
    const pageSize = paging.paged ? paging.pageSize : paging.limit;
    const page = paging.paged ? paging.page : 1;
    const comparisons = paging.paged
      ? db.prepare(`SELECT sc.*, t.name AS team_name FROM shadow_comparisons sc
          JOIN teams t ON t.id = sc.team_id ${where} ORDER BY sc.created_at DESC LIMIT ? OFFSET ?`)
        .all(...params, pageSize, paging.offset)
      : db.prepare(`SELECT sc.*, t.name AS team_name FROM shadow_comparisons sc
          JOIN teams t ON t.id = sc.team_id ${where} ORDER BY sc.created_at DESC LIMIT ?`)
        .all(...params, paging.limit);
    return {
      summary: {
        ...summary,
        comparisons: summary.comparisons || 0,
        completed: summary.completed || 0,
        failed: summary.failed || 0,
        skipped_budget: summary.skipped_budget || 0,
        dropped: summary.dropped || 0,
        changed: summary.changed || 0,
        candidate_spend_inr: summary.candidate_spend_inr || 0,
        avg_candidate_latency_ms: summary.avg_candidate_latency_ms || 0,
      },
      queue: shadowQueueState(),
      comparisons,
      ...paginationMeta(total, page, pageSize)
    };
  });

  app.get("/api/shadow/:comparisonId", async (request, reply) => {
    const comparison = db.prepare(`SELECT sc.*, t.name AS team_name FROM shadow_comparisons sc
      JOIN teams t ON t.id = sc.team_id WHERE sc.id = ?`).get(request.params.comparisonId);
    return comparison ? { comparison } : reply.code(404).send({ error: "Shadow comparison not found" });
  });

  app.get("/api/analytics/spend", async (request, reply) => {
    const requestedDate = request.query.date;
    const date = requestedDate || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) {
      return reply.code(400).send({ error: "date must be a valid YYYY-MM-DD date in UTC" });
    }
    const startUtc = `${date}T00:00:00.000Z`;
    const endUtc = new Date(Date.parse(startUtc) + 86400000).toISOString();
    const teams = db.prepare(`SELECT t.id AS team_id, t.name,
      COALESCE(SUM(tr.cost_inr), 0) AS spend_inr, COUNT(tr.id) AS request_count
      FROM teams t LEFT JOIN traces tr ON tr.team_id = t.id
        AND tr.created_at >= ? AND tr.created_at < ?
      GROUP BY t.id
      HAVING COUNT(tr.id) > 0
      ORDER BY spend_inr DESC, t.name COLLATE NOCASE ASC`).all(startUtc, endUtc);
    return {
      date,
      timezone: "UTC",
      start_utc: startUtc,
      end_utc_exclusive: endUtc,
      currency: "INR",
      total_spend_inr: teams.reduce((sum, team) => sum + team.spend_inr, 0),
      request_count: teams.reduce((sum, team) => sum + team.request_count, 0),
      top_spending_team: teams[0] || null,
      teams
    };
  });

  app.get("/api/cache", async () => {
    const row = db.prepare("SELECT SUM(cache_hit) AS hits, COUNT(*) AS total FROM traces").get();
    return { entries: getCacheEntryCount(), hit_rate: row.total ? row.hits / row.total : 0 };
  });
};
