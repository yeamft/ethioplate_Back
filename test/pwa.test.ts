import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import sharp from "sharp";
import {
  accessTokenFor,
  buildTestApp,
  createStaff,
  createTenant,
  startTestDb,
  type TestDb,
} from "./helpers.js";

let testDb: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
let tokenA: string;
let tokenB: string;
const APP_ORIGIN = "http://localhost:8080";

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  const tenantB = await createTenant(testDb.sql, "tenant-b");
  await createStaff(testDb.sql, {
    email: "boss@b.example",
    password: "b-pass",
    name: "B Boss",
    role: "Administrator",
    tenantId: tenantB,
  });
  app = await buildTestApp(testDb);
  tokenA = await accessTokenFor(app, "manager@example.com", "manager123");
  tokenB = await accessTokenFor(app, "boss@b.example", "b-pass");
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const saveProfile = async (token: string, profile: Record<string, unknown>) => {
  const res = await app.inject({
    method: "PUT",
    url: "/modules/settings/records",
    headers: { authorization: `Bearer ${token}` },
    payload: { records: [{ id: "restaurant_profile", ...profile }] },
  });
  assert.equal(res.statusCode, 200, res.body);
};

const manifest = (tenant: string, origin = APP_ORIGIN) =>
  app.inject({
    method: "GET",
    url: `/public/${tenant}/manifest.webmanifest?origin=${encodeURIComponent(origin)}`,
  });

async function icon(tenant: string, file: string) {
  const res = await app.inject({ method: "GET", url: `/public/${tenant}/icons/${file}` });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers["content-type"], "image/png");
  return res.rawPayload;
}

/** RGB of the pixel at the centre of a PNG. */
async function centre(png: Buffer) {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return [data[at], data[at + 1], data[at + 2]];
}

describe("per-restaurant PWA install data", () => {
  test("each restaurant's manifest carries its own name and icons", async () => {
    const red = await sharp({
      create: { width: 300, height: 200, channels: 3, background: { r: 200, g: 0, b: 0 } },
    })
      .png()
      .toBuffer();
    await saveProfile(tokenB, {
      name: "Habesha House",
      shortName: "Habesha",
      logoUrl: `data:image/png;base64,${red.toString("base64")}`,
    });

    const res = await manifest("tenant-b");
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers["content-type"]), /application\/manifest\+json/);
    const body = res.json();
    assert.equal(body.name, "Habesha House");
    assert.equal(body.short_name, "Habesha");
    assert.equal(body.start_url, `${APP_ORIGIN}/app`);
    assert.equal(body.scope, `${APP_ORIGIN}/`);
    assert.equal(body.id, `${APP_ORIGIN}/`);
    assert.deepEqual(
      body.icons.map((i: { src: string; purpose: string }) => [i.src.split("?")[0], i.purpose]),
      [
        ["icons/192.png", "any"],
        ["icons/512.png", "any"],
        ["icons/maskable-512.png", "maskable"],
      ],
    );

    // The uploaded logo is drawn, centred on a square.
    for (const [file, size] of [
      ["192.png", 192],
      ["512.png", 512],
      ["maskable-512.png", 512],
      ["180.png", 180],
      ["48.png", 48],
    ] as const) {
      const png = await icon("tenant-b", file);
      const meta = await sharp(png).metadata();
      assert.deepEqual([meta.width, meta.height], [size, size], file);
      assert.deepEqual(await centre(png), [200, 0, 0], file);
    }

    // Another restaurant without a logo keeps its own name and the generic icon.
    await saveProfile(tokenA, { name: "Default Diner" });
    const other = (await manifest("default")).json();
    assert.equal(other.name, "Default Diner");
    assert.notDeepEqual(await centre(await icon("default", "192.png")), [200, 0, 0]);
  });

  test("a new logo changes the icon URLs", async () => {
    const before = (await manifest("tenant-b")).json().icons[0].src;
    const blue = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 0, g: 0, b: 200 } },
    })
      .png()
      .toBuffer();
    await saveProfile(tokenB, {
      name: "Habesha House",
      logoUrl: `data:image/png;base64,${blue.toString("base64")}`,
    });
    const afterChange = (await manifest("tenant-b")).json().icons[0].src;
    assert.notEqual(afterChange, before);
    assert.deepEqual(await centre(await icon("tenant-b", "512.png")), [0, 0, 200]);
  });

  test("only trusted app origins and real restaurants are served", async () => {
    assert.equal((await manifest("tenant-b", "https://evil.example")).statusCode, 400);
    assert.equal((await manifest("nope")).statusCode, 404);
    const missing = await app.inject({ method: "GET", url: "/public/nope/icons/192.png" });
    assert.equal(missing.statusCode, 404);
    const badFile = await app.inject({ method: "GET", url: "/public/tenant-b/icons/../../x" });
    assert.notEqual(badFile.statusCode, 200);
  });

  test("logo links outside Cloudinary are never fetched", async () => {
    await saveProfile(tokenA, {
      name: "Default Diner",
      logoUrl: "http://169.254.169.254/latest/meta-data/logo.png",
    });
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      fetched += 1;
      return realFetch(...args);
    }) as typeof fetch;
    try {
      const png = await icon("default", "48.png");
      assert.equal((await sharp(png).metadata()).width, 48);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(fetched, 0);
  });
});
