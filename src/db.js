"use strict";

/**
 * SQLite schema, incremental migrations, and shared prepared statements.
 * Both the main process and the trace writer thread open the same WAL database.
 */

const crypto = require("node:crypto");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { DATA_DIR } = require("./config");

const db = new DatabaseSync(path.join(DATA_DIR, "tomato.sqlite"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, rpm INTEGER NOT NULL DEFAULT 60,
    budget_inr REAL NOT NULL DEFAULT 1000, spent_inr REAL NOT NULL DEFAULT 0,
    token_budget INTEGER NOT NULL DEFAULT 100000, tokens_used INTEGER NOT NULL DEFAULT 0,
    blocked_topics TEXT NOT NULL DEFAULT '[]', policy TEXT NOT NULL DEFAULT 'cheapest',
    shadow_enabled INTEGER NOT NULL DEFAULT 0, shadow_sample_rate REAL NOT NULL DEFAULT 0,
    shadow_candidate TEXT NOT NULL DEFAULT '', shadow_budget_inr REAL NOT NULL DEFAULT 0,
    shadow_spent_inr REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT NOT NULL UNIQUE, key_hash TEXT PRIMARY KEY, team_id TEXT NOT NULL, label TEXT NOT NULL,
    created_at TEXT NOT NULL, FOREIGN KEY(team_id) REFERENCES teams(id)
  );
  CREATE TABLE IF NOT EXISTS prompts (
    name TEXT NOT NULL, version INTEGER NOT NULL, template TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
    PRIMARY KEY(name, version)
  );
  CREATE TABLE IF NOT EXISTS eval_datasets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, cases TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS eval_runs (
    id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL, results TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed', error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS traces (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL, route TEXT, provider TEXT,
    prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL,
    embedding_tokens INTEGER NOT NULL DEFAULT 0,
    cost_inr REAL NOT NULL, latency_ms INTEGER NOT NULL, cache_hit INTEGER NOT NULL,
    fallback INTEGER NOT NULL, status INTEGER NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(team_id) REFERENCES teams(id)
  );
  CREATE TABLE IF NOT EXISTS shadow_comparisons (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, team_id TEXT NOT NULL,
    primary_provider TEXT NOT NULL, candidate_provider TEXT NOT NULL,
    status TEXT NOT NULL, primary_output TEXT, candidate_output TEXT,
    output_changed INTEGER, primary_latency_ms INTEGER NOT NULL DEFAULT 0,
    candidate_latency_ms INTEGER NOT NULL DEFAULT 0, primary_cost_inr REAL NOT NULL DEFAULT 0,
    candidate_tokens INTEGER NOT NULL DEFAULT 0,
    candidate_cost_inr REAL NOT NULL DEFAULT 0, error TEXT,
    created_at TEXT NOT NULL, completed_at TEXT,
    FOREIGN KEY(team_id) REFERENCES teams(id)
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, amount_inr REAL NOT NULL,
    refundable INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO orders (id, status, amount_inr, refundable)
    VALUES ('ORD-1001', 'delivered', 1299, 1), ('ORD-1002', 'shipped', 899, 0);
`);

// Add columns introduced by later versions without destroying existing data.
const apiKeyColumns = new Set(db.prepare("PRAGMA table_info(api_keys)").all().map(column => column.name));
if (!apiKeyColumns.has("id")) {
  db.exec("ALTER TABLE api_keys ADD COLUMN id TEXT");
  const keysWithoutId = db.prepare("SELECT key_hash FROM api_keys WHERE id IS NULL").all();
  const updateKeyId = db.prepare("UPDATE api_keys SET id = ? WHERE key_hash = ?");
  for (const key of keysWithoutId) updateKeyId.run(crypto.randomUUID(), key.key_hash);
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS api_keys_id_idx ON api_keys(id)");
const traceColumns = new Set(db.prepare("PRAGMA table_info(traces)").all().map(column => column.name));
if (!traceColumns.has("embedding_tokens")) db.exec("ALTER TABLE traces ADD COLUMN embedding_tokens INTEGER NOT NULL DEFAULT 0");
const teamColumns = new Set(db.prepare("PRAGMA table_info(teams)").all().map(column => column.name));
if (!teamColumns.has("token_budget")) db.exec("ALTER TABLE teams ADD COLUMN token_budget INTEGER NOT NULL DEFAULT 100000");
if (!teamColumns.has("tokens_used")) db.exec("ALTER TABLE teams ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_enabled")) db.exec("ALTER TABLE teams ADD COLUMN shadow_enabled INTEGER NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_sample_rate")) db.exec("ALTER TABLE teams ADD COLUMN shadow_sample_rate REAL NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_candidate")) db.exec("ALTER TABLE teams ADD COLUMN shadow_candidate TEXT NOT NULL DEFAULT ''");
if (!teamColumns.has("shadow_budget_inr")) db.exec("ALTER TABLE teams ADD COLUMN shadow_budget_inr REAL NOT NULL DEFAULT 0");
if (!teamColumns.has("shadow_spent_inr")) db.exec("ALTER TABLE teams ADD COLUMN shadow_spent_inr REAL NOT NULL DEFAULT 0");
if (!teamColumns.has("ab_enabled")) db.exec("ALTER TABLE teams ADD COLUMN ab_enabled INTEGER NOT NULL DEFAULT 0");
if (!teamColumns.has("ab_b_policy")) db.exec("ALTER TABLE teams ADD COLUMN ab_b_policy TEXT NOT NULL DEFAULT 'fastest'");
if (!teamColumns.has("ab_split")) db.exec("ALTER TABLE teams ADD COLUMN ab_split REAL NOT NULL DEFAULT 0.5");
const shadowColumns = new Set(db.prepare("PRAGMA table_info(shadow_comparisons)").all().map(column => column.name));
if (!shadowColumns.has("primary_cost_inr")) db.exec("ALTER TABLE shadow_comparisons ADD COLUMN primary_cost_inr REAL NOT NULL DEFAULT 0");
const evalColumns = new Set(db.prepare("PRAGMA table_info(eval_runs)").all().map(column => column.name));
if (!evalColumns.has("status")) db.exec("ALTER TABLE eval_runs ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'");
if (!evalColumns.has("error")) db.exec("ALTER TABLE eval_runs ADD COLUMN error TEXT");

const insertTrace = db.prepare(`
  INSERT INTO traces (id, team_id, route, provider, prompt_tokens, completion_tokens, embedding_tokens,
    cost_inr, latency_ms, cache_hit, fallback, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const getTeam = db.prepare("SELECT * FROM teams WHERE id = ?");
const teamForKey = db.prepare(`
  SELECT teams.* FROM api_keys JOIN teams ON teams.id = api_keys.team_id
  WHERE api_keys.key_hash = ?
`);

module.exports = { db, insertTrace, getTeam, teamForKey, closeDatabase: () => db.close() };
