const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("dashboard pagination, filters, and detail endpoints work", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-dashboard-"));
  const child = spawn(process.execPath, ["--experimental-sqlite", path.join(__dirname, "..", "server.js")], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: "0", TOMATO_DATA_DIR: dataDir, TOMATO_EVAL_MODE: "true", TOMATO_ADMIN_TOKEN: "dash-admin" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let startupError = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { startupError += chunk.toString(); });
  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Server startup timed out: ${output}\n${startupError}`)), 8000);
      const inspect = () => {
        const match = /listening on :(\d+)/.exec(output);
        if (match) {
          clearTimeout(deadline);
          resolve(`http://127.0.0.1:${match[1]}`);
        } else if (child.exitCode !== null) {
          clearTimeout(deadline);
          reject(new Error(`Server exited during startup: ${output}\n${startupError}`));
        }
      };
      child.stdout.on("data", inspect);
      child.on("exit", inspect);
      inspect();
    });
    const json = async (url, options) => {
      const response = await fetch(`${baseUrl}${url}`, options);
      return { status: response.status, body: await response.json() };
    };
    const adminHeaders = { "x-admin-token": "dash-admin" };
    const keys = [];
    for (const name of ["alpha", "beta", "gamma"]) {
      const created = await json("/api/eval/team", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name })
      });
      assert.equal(created.status, 201);
      keys.push(created.body.api_key);
    }
    for (let i = 0; i < 5; i++) {
      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${keys[i % keys.length]}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: `Paginate request ${i}` }], temperature: 0.7 })
      });
      assert.equal(response.status, 200);
    }
    let traces;
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      traces = await json("/api/traces", { headers: adminHeaders });
      if (traces.body.total >= 5) break;
    }
    assert.equal(traces.body.total, 5);
    const firstPage = await json("/api/traces?page=1&page_size=2", { headers: adminHeaders });
    const secondPage = await json("/api/traces?page=2&page_size=2", { headers: adminHeaders });
    assert.equal(firstPage.status, 200);
    assert.equal(firstPage.body.traces.length, 2);
    assert.equal(firstPage.body.total, 5);
    assert.equal(firstPage.body.pages, 3);
    assert.equal(firstPage.body.page, 1);
    assert.equal(firstPage.body.page_size, 2);
    assert.equal(secondPage.body.traces.length, 2);
    assert.equal(secondPage.body.page, 2);
    assert.notEqual(firstPage.body.traces[0].id, secondPage.body.traces[0].id);
    const legacy = await json("/api/traces?limit=2", { headers: adminHeaders });
    assert.equal(legacy.body.traces.length, 2);
    assert.equal(legacy.body.total, 5);
    const detail = await json(`/api/traces/${encodeURIComponent(firstPage.body.traces[0].id)}`, { headers: adminHeaders });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.trace.id, firstPage.body.traces[0].id);
    assert.equal(detail.body.trace.team_name, firstPage.body.traces[0].team_name);
    const missing = await json("/api/traces/does-not-exist", { headers: adminHeaders });
    assert.equal(missing.status, 404);
    const filtered = await json(`/api/traces?team_id=${encodeURIComponent(firstPage.body.traces[0].team_id)}&status=ok&page=1&page_size=10`, { headers: adminHeaders });
    assert.equal(filtered.status, 200);
    assert.ok(filtered.body.total > 0);
    assert.ok(filtered.body.traces.every(trace => trace.status < 400 && trace.team_id === firstPage.body.traces[0].team_id));
    const teams = await json("/api/teams?page=1&page_size=2", { headers: adminHeaders });
    assert.equal(teams.body.teams.length, 2);
    assert.equal(teams.body.total, 3);
    assert.equal(teams.body.pages, 2);
    const shadow = await json("/api/shadow?page=1&page_size=1", { headers: adminHeaders });
    assert.equal(shadow.status, 200);
    assert.equal(shadow.body.total, 0);
    assert.equal(shadow.body.pages, 1);
    assert.equal(shadow.body.summary.completed, 0);
    const missingShadow = await json("/api/shadow/does-not-exist", { headers: adminHeaders });
    assert.equal(missingShadow.status, 404);
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(resolve, 2000).unref();
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
