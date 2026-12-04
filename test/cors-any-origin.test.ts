import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildTestApp, startTestDb, type TestDb } from "./helpers.js";

// CORS_ORIGIN=* lets any web origin use the API and install the app.
let testDb: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
const SITE = "https://any-site.example";

before(async () => {
  testDb = await startTestDb();
  app = await buildTestApp(testDb, { env: { CORS_ORIGIN: "*" } });
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

test("CORS_ORIGIN=* echoes any origin, with credentials", async () => {
  const res = await app.inject({
    method: "OPTIONS",
    url: "/health",
    headers: { origin: SITE, "access-control-request-method": "PUT" },
  });
  assert.equal(res.headers["access-control-allow-origin"], SITE);
  assert.equal(res.headers["access-control-allow-credentials"], "true");
});

test("CORS_ORIGIN=* serves the install manifest for any web origin", async () => {
  const res = await app.inject({
    method: "GET",
    url: `/public/default/manifest.webmanifest?origin=${encodeURIComponent(SITE)}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(JSON.parse(res.body).start_url, `${SITE}/app`);
});

test("CORS_ORIGIN=* still refuses non-web manifest origins", async () => {
  const res = await app.inject({
    method: "GET",
    url: `/public/default/manifest.webmanifest?origin=${encodeURIComponent("ftp://files.example")}`,
  });
  assert.equal(res.statusCode, 400);
});
