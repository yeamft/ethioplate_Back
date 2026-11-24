import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import type { Db, Sql } from "../src/db/client.js";
import { testEnv as env } from "./helpers.js";

function fakeSql(ok: boolean): Sql {
  const fn = async () => {
    if (!ok) throw new Error("connection refused");
    return [{ "?column?": 1 }];
  };
  return Object.assign(fn, { end: async () => {} }) as unknown as Sql;
}

async function makeApp(dbOk = true) {
  return buildApp({ env, db: {} as Db, sql: fakeSql(dbOk), logger: false });
}

test("GET /health returns ok", async () => {
  const app = await makeApp();
  const res = await app.inject({ method: "GET", url: "/health" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: "ok" });
  await app.close();
});

test("GET /health/db reports latency when the database answers", async () => {
  const app = await makeApp(true);
  const res = await app.inject({ method: "GET", url: "/health/db" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status, "ok");
  assert.equal(typeof res.json().latencyMs, "number");
  await app.close();
});

test("GET /health/db returns 503 when the database is down", async () => {
  const app = await makeApp(false);
  const res = await app.inject({ method: "GET", url: "/health/db" });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), { status: "error", message: "database unavailable" });
  await app.close();
});

test("CORS allows the configured frontend origin", async () => {
  const app = await makeApp();
  const res = await app.inject({
    method: "OPTIONS",
    url: "/health",
    headers: { origin: "http://localhost:8080", "access-control-request-method": "GET" },
  });
  assert.equal(res.headers["access-control-allow-origin"], "http://localhost:8080");
  await app.close();
});

test("CORS lets the frontend use every write method (PUT, DELETE)", async () => {
  const app = await makeApp();
  for (const method of ["PUT", "DELETE", "POST"]) {
    const res = await app.inject({
      method: "OPTIONS",
      url: "/catalog/stations",
      headers: {
        origin: "http://localhost:8080",
        "access-control-request-method": method,
        "access-control-request-headers": "authorization,content-type",
      },
    });
    const allowed = String(res.headers["access-control-allow-methods"] ?? "")
      .split(",")
      .map((m) => m.trim());
    assert.ok(allowed.includes(method), `${method} allowed (got ${allowed.join(",")})`);
  }
  await app.close();
});
